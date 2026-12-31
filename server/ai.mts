// AI requests on the editor owner: what a frame sent goes to the model round by round, with the tools it asks for in
// between, and comes back to that frame as events while the model writes.
import { installAiContext } from './ai-context.mts';
import type { RoundEnvelope } from './ai-context.mts';
import { installAiEditorTools } from './ai-editor-tools.mts';
import { installAiInline } from './ai-inline.mts';
import { MAX_PROMPT_BYTES, RoundDelta, validToolIdentifier } from './ai-models.mts';
import type { ChatBackend, ChatMessage, ToolHistory } from './ai-models.mts';
import type { BrainMemorySignal } from './ai-brain-memory.mts';
import { byteLength, control } from './ai-owner.mts';
import type { AiClient, AiModels, AiOwner } from './ai-owner.mts';
import { copyJson, isJsonObject } from './ai-tool-schema.mts';
import { installAiTools } from './ai-tools.mts';
import type { Answer, ToolRequest } from './ai-tools.mts';
import type { SchemeValue } from './main.mts';
import type { Backend, ModelRequest, RoundResult } from './models.mts';
import { Aborted } from './scheme-values.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
export type Round = (beginReceive: () => Gen<void>) => Gen<RoundResult>;
type Settings = { backend?: string; model?: string; system?: string; temperature?: number; 'max-tokens'?: number; effort?: string;
  stream?: boolean; 'confirm-tools'?: boolean | 'auto' };
type Question = { id: number; answer: PromiseWithResolvers<unknown> };
type Request = { job: EdJob<SchemeValue>; question: Question | null };

const MAX_JOBS = 32, ROUND_LIMIT = 'ai-tool-round-limit';
/* Text goes out at once, then in pieces of TEXT_MS or TEXT_CHARS, whichever is full first. */
const TEXT_MS = 40, TEXT_CHARS = 4096;
const text = (v: unknown) => typeof v === 'string';
const SETTINGS: Record<keyof Settings, (v: unknown) => boolean> = {
  backend: text, model: text, system: text, effort: text,
  temperature: v => typeof v === 'number' && v >= 0 && v <= 2,
  'max-tokens': v => typeof v === 'number' && Number.isSafeInteger(v) && v > 0,
  stream: v => typeof v === 'boolean', 'confirm-tools': v => typeof v === 'boolean' || v === 'auto',
};
const record = (v: unknown): Record<string, unknown> => v && typeof v === 'object' ? v as Record<string, unknown> : {};

export function installAi(server: AiOwner, models: AiModels): void {
  const { Ed, L, threads } = server, { S } = L;
  const requests = new Map<AiClient, Map<unknown, Request>>();
  let running = 0, sequence = 0;
  const intern = (s: string): SchemeValue => S.intern(s);
  const error = (message: string) => new S.SchemeError('user-error', message, []);
  const D = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue) => {
    const proc = L.D(name, args, doc, fn);
    proc.where = 'server';
    return proc;
  };
  const context = installAiContext(server);
  const tools = installAiTools(server, D);
  installAiEditorTools(server, tools.make, context.checkFile);

  /* Run BODY in a thread of its own that ends with its job. */
  function start(name: string, quiet: boolean, body: () => SchemeGen): EdJob<SchemeValue> {
    if (running >= MAX_JOBS) throw error('Too many AI requests are running');
    const buffer = Ed.E.current;
    const job: EdJob<SchemeValue> = Ed.jobs.start({ name, kind: 'ai', quiet }, async (ctx: EdJobContext) => {
      const thread = threads.spawn(body, { name, buffer, by: { kind: 'agent', agent: name }, debugOnError: false });
      ctx.onCancel(() => { thread.kill(); return thread.done.then(() => {}, () => {}); });
      try { return await thread.done; }
      catch (e) { if (e instanceof Aborted) job.cancel(); throw e; }
    });
    running++;
    const over = () => { running--; };
    void job.promise.then(over, over);
    return job;
  }
  /* Read one round of BACKEND with the transport hooks around it, giving WRITE the text as it comes. */
  function* read(client: AiClient, backend: Backend, count: Omit<RoundEnvelope, 'id'>, round: Round, write: (text: string) => void): Gen<RoundResult> {
    const envelope = { id: ++sequence, ...count };
    let direction: 'send' | 'receive' = 'send';
    yield* context.transport(client, backend, 'send', envelope, null);
    const producer = round(function* () {
      yield* context.transport(client, backend, 'send', envelope, 'sent');
      direction = 'receive';
      yield* context.transport(client, backend, 'receive', envelope, null);
    });
    try {
      let step = producer.next();
      while (!step.done) {
        if (step.value instanceof RoundDelta) { write(step.value.text); step = producer.next(); continue; }
        let value;
        try { value = yield step.value; }
        catch (e) { step = producer.throw(e); continue; }
        step = producer.next(value);
      }
      yield* context.transport(client, backend, 'receive', envelope, step.value.reason);
      return step.value;
    } catch (e) {
      if (!control(S, e)) yield* context.transport(client, backend, direction, envelope, 'error');
      throw e;
    } finally { producer.return(undefined!); }
  }

  /* #f leaves a setting out, but for the two where it says no. */
  function readSettings(raw: unknown): Settings {
    const settings = Object.entries(record(raw)).filter(([key, value]) => value !== false || key === 'stream' || key === 'confirm-tools');
    for (const [key, value] of settings)
      if (!Object.hasOwn(SETTINGS, key) || !SETTINGS[key as keyof Settings](value)) throw error(`AI request: ${key} cannot be ${JSON.stringify(value)}`);
    return Object.fromEntries(settings);
  }
  function readHistory(content: string, raw: unknown[]): ToolHistory {
    const history: ToolHistory = { blocks: content ? [{ type: 'text', text: content }] : [], results: [] };
    for (const item of raw) {
      const { id, name, arguments: written, outcome, result } = record(item);
      let args;
      try { args = copyJson(JSON.parse(String(written))); } catch { args = null; }
      if (!validToolIdentifier(id) || !validToolIdentifier(name) || !isJsonObject(args) || typeof result !== 'string')
        throw error('AI request: an earlier tool call needs an id, a name, arguments as a JSON object, and its result');
      history.blocks.push({ type: 'toolCall', id, name, arguments: args });
      history.results.push({ id, name, text: result, isError: outcome !== 'ok' });
    }
    return history;
  }
  function readMessages(raw: unknown, system: string | undefined): ChatMessage[] {
    const messages: ChatMessage[] = (Array.isArray(raw) ? raw : []).map(item => {
      const { role, text: content, calls } = record(item);
      if (role !== 'user' && role !== 'assistant' || typeof content !== 'string') throw error('AI request: a message has a role, user or assistant, and a text');
      return { role, content, ...(role === 'assistant' && Array.isArray(calls) && calls.length ? { toolHistory: readHistory(content, calls) } : {}) };
    });
    if (!messages.length) throw error('There is nothing to send');
    if (byteLength(JSON.stringify(messages)) > MAX_PROMPT_BYTES) throw error('That is too much text for one AI request');
    return system ? [{ role: 'system', content: system }, ...messages] : messages;
  }
  /* The model of BACKEND called NAME, or its own when that is #f. */
  const nameOf = (value: SchemeValue) => value instanceof S.Sym ? value.name : value;
  function modelOf(backend: ChatBackend, name: SchemeValue): string {
    const wanted = nameOf(name), { model, tier } = models.resolve(backend, undefined, wanted);
    if (wanted && model !== wanted) throw error(`${backend.name} has no model called ${wanted}`);
    return model ?? tier;
  }

  /* Who is asked when a request names the backend NAME and MODEL, or leaves them out. */
  function asked(name: unknown, model: SchemeValue): { backend: ChatBackend; model: string } {
    const backend = chosen(name);
    return { backend, model: modelOf(backend, model || (name ? false : Ed.defaultValue('ai-chat-model'))) };
  }

  function send(client: AiClient, ticket: unknown, rawMessages: unknown, rawSettings: unknown, rawTools: unknown) {
    const settings = readSettings(rawSettings), messages = readMessages(rawMessages, settings.system);
    const { backend, model } = asked(settings.backend, settings.model ?? false);
    const specs = tools.specs(Array.isArray(rawTools) ? rawTools.map(String) : []);
    const req: ModelRequest = { model, tier: 'default', messages, tools: specs, effort: settings.effort,
      maxTokens: settings['max-tokens'], temperature: settings.temperature };
    const tell = (kind: string, fields: object = {}) => { if (!client.closed) client.send({ t: 'ai.event', ticket, kind, ...fields }); };

    let waiting = '', timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer); timer = undefined;
      if (waiting) tell('text', { text: waiting });
      waiting = '';
    };
    const tick = () => { if (waiting) { flush(); timer = setTimeout(tick, TEXT_MS); } else timer = undefined; };
    const write = (delta: string) => {
      waiting += delta;
      if (settings.stream !== false && (!timer || waiting.length >= TEXT_CHARS)) tick();
    };
    /* Ask the frame, and wait. A request has one tool at work, so one question. */
    const inquire = function* (kind: string, fields: object, why: string): Gen<unknown> {
      const question: Question = { id: ++sequence, answer: Promise.withResolvers() };
      request.question = question;
      tell(kind, { id: question.id, ...fields });
      try { return yield new S.Block(question.answer.promise, why); }
      finally { request.question = null; }
    };
    const toolRequest: ToolRequest = { backend, tools: specs.map(s => s.name), confirm: settings['confirm-tools'] ?? 'auto', allowed: false,
      warn: warning => client.send({ t: 'msg', level: 'warn', text: warning }),
      *ask({ name }, preview) {
        const answer = yield* inquire('ask', { name, preview }, 'an answer about an AI tool');
        return answer === 'yes' || answer === 'all' ? answer : 'no';
      },
      *frame(op, args) {
        const { value, problem } = record(yield* inquire('buffers', { op, ...args }, 'a buffer of the frame'));
        if (problem) throw error(String(problem));
        return value;
      } };
    const job = start(`AI ${backend.name} ${model}`, true, function* () {
      tell('start', { backend: backend.name, model, recipient: server.recipient(backend.endpoint) ?? '' });
      for (let rounds = 0; ; rounds++) {
        let content = '';
        const result = yield* read(client, backend, { messages: messages.length, tools: specs.length },
          beginReceive => models.singleRoundG(backend, req, () => {}, beginReceive), delta => { content += delta; write(delta); });
        flush();
        if (result.usage) tell('usage', result.usage);
        if (result.ignored) client.send({ t: 'msg', level: 'info', text: `${backend.name} / ${model} does not accept ${result.ignored.join(' and ')}; answered without` });
        if (result.reason !== 'tools') return intern(result.reason);
        if (rounds >= Number(L.get(ROUND_LIMIT))) throw error(`The model asked for tools more than ${ROUND_LIMIT} (${rounds}) times`);
        const history: ToolHistory = { blocks: result.toolBlocks ?? [], results: [] };
        for (const { callId: id, name, input } of result.calls) {
          const call = { id, name, args: input };
          tell('tool-call', { id, name, arguments: JSON.stringify(input) });
          const { outcome, text: answer } = yield* tools.run(call, toolRequest);
          tell('tool-result', { id, name, outcome, text: answer });
          history.results.push({ id, name, text: answer, isError: outcome !== 'ok' });
        }
        messages.push({ role: 'assistant', content, toolHistory: history });
      }
    });
    const request: Request = { job, question: null };
    const mine = requests.get(client) ?? new Map<unknown, Request>();
    requests.set(client, mine.set(ticket, request));
    const stop = (reason: string, message?: string) => {
      flush();
      mine.delete(ticket);
      if (!mine.size) requests.delete(client);
      tell('stop', { reason, message: message ?? null });
    };
    void job.promise.then(reason => stop((reason as { name: string }).name), (e: unknown) => {
      if (job.state === 'cancelled') return stop('cancelled');
      if (!(e instanceof S.SchemeError)) server.log.warn('ai', { event: 'request failed', message: String(e) });
      stop('error', e instanceof S.SchemeError ? S.errorMessage(e) : 'The AI request failed');
    });
  }
  server.defineCommand('ai-send', (client, [ticket, messages, settings, names]) => {
    try {
      if (client.kind !== 'frame' || requests.get(client)?.has(ticket)) throw error('An AI request needs a frame and a ticket of its own');
      send(client, ticket, messages, settings, names);
      return { value: true };
    } catch (e) { return { error: server.conditionOf(e) }; }
  });
  server.onMessage('ai-cancel', (client, { ticket }) => { requests.get(client)?.get(ticket)?.job.cancel(); });
  server.onMessage('ai-answer', (client, { ticket, id, answer }) => {
    const question = requests.get(client)?.get(ticket)?.question;
    if (question?.id === id) question!.answer.resolve(answer);
  });
  server.onDisconnect(client => { for (const { job } of [...requests.get(client)?.values() ?? []]) job.cancel(); });

  const memory = server.brainMemory;
  if (memory) {
    const io = function* <T>(why: string, work: (signal: BrainMemorySignal) => T | Promise<T>): Gen<T> {
      const { signal, abort } = memory.cancellation();
      try {
        const value = work(signal);
        return value instanceof Promise ? yield new S.Block(value, why) : value;
      } finally { abort(); }
    };
    const memoryTool = (operation: 'search' | 'add', description: string, names: string[]) => tools.make({
      name: `second-brain-${operation}`, description, tier: operation === 'search' ? 'execute' : 'write',
      args: S.listOf(names.map(name => S.cons(intern(name), intern('string')))),
      *plan(args) {
        const plan = yield* io('second-brain', signal => memory.plan(operation, args, signal));
        return { preview: plan.preview,
          *check() { yield* io('second-brain', signal => plan.check(signal)); },
          *run() { return yield* io('second-brain', signal => plan.run(signal)); } };
      } });
    memoryTool('search', 'Search up to five titles from the configured second-brain.', ['query']);
    memoryTool('add', 'Save a memory note in the configured second-brain.', ['title', 'body']);
  }

  const wait = L.fnOrNull(intern('job-wait'));
  wait.gen = function* ([job]: SchemeValue[]): SchemeGen {
    if (!L.call('job?', [job])) throw error('job-wait: expected an editor job');
    return yield new S.Block(job.promise, 'an editor job');
  };
  const chosen = (name: unknown): ChatBackend => {
    const backend: ChatBackend = name ? models.backendNamed(name as string, 'AI request') : L.call('%current-backend', []);
    if (!backend) throw error(usable().length ? 'No model is chosen. C-c a, then m, chooses one' : 'No account for a model. Sign in with M-x ai-login');
    return backend;
  };
  const usable = () => [...models.provider.chatBackends()].filter(b => models.provider.usable(b));
  server.defineCommand('ai-files', (_client, [name, named, names]) => {
    try {
      const { backend, model } = asked(name, named as SchemeValue), b = backend as Backend;
      return { value: { backend: b.name, model, texts: (names as string[]).map(name => {
        const file = context.checkFile(b, server.files.resolve(name));
        let text: string | null = null;
        try { text = server.files.read(file, MAX_PROMPT_BYTES); } catch { /* unreadable, or not text */ }
        if (text === null) throw error(`${name} is not a text file that can be sent`);
        return text;
      }) } };
    } catch (e) { return { error: server.conditionOf(e) }; }
  });
  server.defineCommand('ai-models', () => {
    try {
      L.call('%pi-refresh', []);
      const own = L.call('%current-backend', []), chosen = Ed.defaultValue('ai-chat-model');
      return { value: usable().map(b => ({ name: b.name, model: modelOf(b, false), models: b.models, default: b === own && (chosen ? nameOf(chosen) : modelOf(b, false)) }))
        .sort((a, b) => Number(!!b.default) - Number(!!a.default)) };
    } catch (e) { return { error: server.conditionOf(e) }; }
  });
  server.defineCommand('ai-tools', () => ({ value: tools.list() }));

  installAiInline(server, models, { D, start, read, checkFile: context.checkFile });
}
