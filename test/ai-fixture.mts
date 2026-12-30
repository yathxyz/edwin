// A model provider that a test drives by hand, and an attached frame to talk to it from.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { EditClient, makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import type { EdwindChild, FakeSocket, Msg, TestDir } from './edit-client.mts';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

/* One request at the provider. The test writes its answer piece by piece, in the format the path asks for. */
export class Exchange {
  readonly path: string;
  readonly body: Msg;
  readonly closed: Promise<void>;
  private readonly response: http.ServerResponse;
  private blocks = 0;
  private started = false;
  constructor(path: string, body: Msg, response: http.ServerResponse) {
    this.path = path; this.body = body; this.response = response;
    this.closed = new Promise(resolve => response.once('close', () => resolve()));
  }
  private get openAI() { return this.path.startsWith('/openai'); }
  private chunk(delta: object, finish_reason: string | null = null) {
    this.head();
    this.response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', model: this.body.model, created: 1,
      choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  }
  private event(type: string, fields: object) { this.response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`); }
  private head() {
    if (this.started) return;
    this.started = true;
    this.response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (!this.openAI) this.event('message_start', { message: { id: 'fixture', type: 'message', role: 'assistant', model: this.body.model,
      content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 } } });
  }
  private block(content_block: object, delta: object) {
    this.head();
    const index = this.blocks++;
    this.event('content_block_start', { index, content_block });
    this.event('content_block_delta', { index, delta });
    this.event('content_block_stop', { index });
  }
  text(text: string) {
    if (this.openAI) this.chunk({ role: 'assistant', content: text });
    else this.block({ type: 'text', text: '' }, { type: 'text_delta', text });
    return this;
  }
  /* ARGS is written as it is when it is a string. */
  call(id: string, name: string, args: object | string = {}) {
    const text = typeof args === 'string' ? args : JSON.stringify(args);
    if (this.openAI) this.chunk({ tool_calls: [{ index: this.blocks++, id, type: 'function', function: { name, arguments: text } }] });
    else this.block({ type: 'tool_use', id, name, input: {} }, { type: 'input_json_delta', partial_json: text });
    return this;
  }
  end(reason: 'done' | 'length' | 'tools' = 'done') {
    if (this.openAI) {
      this.chunk({}, { done: 'stop', length: 'length', tools: 'tool_calls' }[reason]);
      this.response.end(`data: ${JSON.stringify({ id: 'fixture', model: this.body.model, created: 1, choices: [],
        usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } })}\n\ndata: [DONE]\n\n`);
      return;
    }
    this.head();
    this.event('message_delta', { delta: { stop_reason: { done: 'end_turn', length: 'max_tokens', tools: 'tool_use' }[reason] }, usage: { output_tokens: 2 } });
    this.event('message_stop', {});
    this.response.end();
  }
  /* End the stream without saying so. */
  cut() { this.head(); this.response.end(); }
  answer(status: number, headers: http.OutgoingHttpHeaders = {}) { this.response.writeHead(status, headers).end(); }
}

export class Provider {
  readonly requests: Exchange[] = [];
  origin = '';
  /* What answers when no test waits for the request. */
  reply: ((x: Exchange) => unknown) | undefined;
  private waiting: ((x: Exchange) => void)[] = [];
  private readonly server = http.createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const piece of req) body += piece;
    const x = new Exchange(req.url!, JSON.parse(body), res), wait = this.waiting.shift();
    this.requests.push(x);
    if (wait) wait(x); else void this.reply?.(x);
  });
  async start() {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  /* The next request that comes. */
  next(): Promise<Exchange> { return new Promise(resolve => this.waiting.push(resolve)); }
  async stop() {
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

export const REMOTE = 'https://model.invalid', KEY = 'fixture-key-only';
export type AiEvent = { kind: string; [field: string]: any }; // any: the fields differ by kind
export interface AiFixture {
  provider: Provider; dir: TestDir; child: EdwindChild; cli: EditClient; Ed: Edwin; E: Edwin; L: Edwin; sync: Edwin;
  /* Break the connection of the frame. */
  drop(): void;
  /* Scheme in the frame, and in edwind. */
  frame(source: string): any; // any: a Scheme value
  owner(source: string): Promise<string>;
  /* ai-send from the frame with Scheme data. What its procedure was told is in EVENTS. */
  send(messages: string, settings?: string, tools?: string): { ticket: number; events: AiEvent[]; until(kind: string, count?: number): Promise<AiEvent> };
  until(what: () => unknown, why: string): Promise<void>;
  stop(): Promise<void>;
}

export async function until(what: () => unknown, why: string) {
  for (const end = Date.now() + 8000; !what(); await new Promise(resolve => setTimeout(resolve, 5)))
    if (Date.now() > end) throw new Error(`timeout waiting for ${why}`);
}

/* edwind with the backends "anthropic", which is not on this machine as far as edwind knows, and "Local", an
   openai-chat one on loopback; and one attached frame. PRELOAD is more code for edwind's process, INIT is init.scm. */
export async function startAi({ config = {}, preload = '', init }: { config?: Record<string, unknown>; preload?: string; init?: string } = {}): Promise<AiFixture> {
  const provider = new Provider();
  await provider.start();
  const dir = makeDir({ models: { anthropic: { baseUrl: REMOTE, credential: 'model-key' }, tiers: { default: 'model-one', quick: 'model-two' } }, ...config });
  const secrets = path.join(dir.root, 'credentials'), mock = path.join(dir.root, 'preload.mjs');
  fs.mkdirSync(secrets, { mode: 0o700 });
  for (const name of ['model-key', 'brain-key']) fs.writeFileSync(path.join(secrets, name), KEY, { mode: 0o400 });
  fs.writeFileSync(mock, `
    const actual = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith(${JSON.stringify(provider.origin)})) return actual(url, init);
      if (!url.startsWith(${JSON.stringify(REMOTE)})) throw new Error('unexpected model destination');
      return actual(url.replace(${JSON.stringify(REMOTE)}, ${JSON.stringify(provider.origin)}), init);
    };
    ${preload}`);
  if (init) fs.writeFileSync(path.join(dir.dirs.config, 'init.scm'), init);
  const child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: secrets, NODE_OPTIONS: `--import=${pathToFileURL(mock).href}` } });
  const cli = new EditClient(dir.cfg.socket);
  await cli.connect(); await cli.hello();
  const owner = async (source: string) => {
    const r = await cli.form(source);
    assert.equal(r.error, undefined, JSON.stringify(r.error));
    return r.value as string;
  };
  await owner(`(ai-make-backend "Local" 'openai-chat :url "${provider.origin}/openai" :models '("local-model"))`);
  const Ed = loadEdwin(createHost({ workers: false })), L = (globalThis as unknown as { L: Edwin }).L;
  const connect = transport(dir.cfg.socket);
  let socket: FakeSocket | undefined;
  const sync = await Ed.bootServed({ transport: () => (socket = connect()), device: 'ai-frame' });
  await Ed.whenIdle();
  const frame = (source: string) => { L.resetOps(); return L.evalText(source); };
  const plain = (v: any): any => v instanceof L.S.Sym ? v.name : v; // any: a Scheme value
  let logs = 0;
  return { provider, dir, child, cli, Ed, E: Ed.E, L, sync, frame, owner, until,
    drop: () => socket!.close(),
    send(messages, settings = "'()", tools = "'()") {
      const events: AiEvent[] = [], name = `ai-fixture-log-${++logs}`;
      L.D(name, 'event', '', ([event]: any[]) => { events.push(Object.fromEntries(L.arr(event).map((row: any) => [plain(row.car), plain(row.cdr)])) as AiEvent); return false; }); // any: Scheme values
      const ticket = Number(frame(`(ai-send ${messages} ${settings} ${tools} ${name})`));
      return { ticket, events, async until(kind, count = 1) {
        await until(() => events.filter(e => e.kind === kind).length >= count, `${kind} in ${JSON.stringify(events)}`);
        return events.filter(e => e.kind === kind)[count - 1];
      } };
    },
    async stop() {
      sync.shutdown(); cli.close();
      await stopEdwind(child);
      await provider.stop();
      fs.rmSync(dir.root, { recursive: true, force: true });
    } };
}

/* ai-send in the protocol, for a client that is no Edwin. Gives the events up to the stop, or the error of the call. */
export async function askRaw(c: EditClient, text: string, settings: Msg = {}, tools: string[] = []): Promise<{ error?: Msg; events: AiEvent[]; text: string }> {
  const ticket = `raw-${c.newRid()}`, events: AiEvent[] = [];
  const sent = await c.request({ t: 'call', cmd: 'ai-send', args: [ticket, [{ role: 'user', text }], settings, tools], ctx: {}, buf: null });
  while (!sent.error && events.at(-1)?.kind !== 'stop') events.push(await c.next(m => m.t === 'ai.event' && m.ticket === ticket) as AiEvent);
  return { error: sent.error, events, text: events.filter(e => e.kind === 'text').map(e => e.text).join('') };
}
