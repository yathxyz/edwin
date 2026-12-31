import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { ModelsError } from '@earendil-works/pi-ai';
import type { Context, Model, Api, AssistantMessage, SimpleStreamOptions, AnthropicEffort, OpenAICompletionsOptions } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { piCatalog } from './pi-catalog.mts';
import { piModels, piStore, PiStoreError } from './pi-store.mts';
import { copyJson, isJsonObject } from './ai-tool-schema.mts';
import { validToolIdentifier, modelProblem, refusedSetting, MAX_ROUND_CALLS, MAX_TOOL_VALUE_BYTES, piOrigin } from './ai-models.mts';
import type { PiInput, PiStep, PiStream, ToolHistoryBlock, ModelRequest, ModelSignal } from './ai-models.mts';

function contextOf(req: ModelRequest, model: Model<Api>, account: boolean): Context {
  const messages: Context['messages'] = [], timestamp = Date.now();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const usage = { ...cost, totalTokens: 0, cost };
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const history = m.toolHistory, replay = history?.replay as AssistantMessage['content'] | undefined;
      const content = replay ?? history?.blocks ?? [{ type: 'text' as const, text: m.content }];
      // Only the model's own message may be sent back as such. Pi adapts what comes from another one.
      messages.push({ role: 'assistant', content, api: model.api, provider: model.provider, model: replay || !account ? model.id : '',
        usage, stopReason: history ? 'toolUse' : 'stop', timestamp });
      const ids = content.filter(block => block.type === 'toolCall').map(block => block.id);
      for (const [i, r] of (history?.results ?? []).entries()) messages.push({ role: 'toolResult', toolCallId: ids[i] ?? r.id, toolName: r.name,
        content: [{ type: 'text', text: r.text }], isError: r.isError, timestamp });
    } else if (m.role === 'user') {
      const images = (m.images ?? []).map(im => ({ type: 'image' as const, data: im.data, mimeType: im.media_type || 'image/png' }));
      messages.push({ role: 'user', content: images.length ? [{ type: 'text', text: m.content }, ...images] : m.content, timestamp });
    }
  }
  const systemPrompt = req.messages.filter(m => m.role === 'system').map(m => m.content).filter(Boolean).join('\n\n');
  const tools = req.tools.map(t => ({ name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} } }));
  return { messages, systemPrompt: systemPrompt || undefined, tools: tools.length ? tools as Context['tools'] : undefined };
}

function result(msg: AssistantMessage, requireStop: boolean, who: string): Extract<PiStep, { result: unknown } | { error: string }> {
  const toolBlocks: ToolHistoryBlock[] = [], ids = new Set<string>();
  const calls = [], badCall = who + ' — The model asked for a tool in a way that cannot be read. Send again';
  if (msg.stopReason === 'error' || msg.stopReason === 'aborted' || (requireStop && !msg.rawStopReason))
    return { error: modelProblem(who, 0) };
  for (const b of msg.content) {
    if (b.type === 'text') toolBlocks.push({ type: 'text', text: b.text });
    if (b.type !== 'toolCall') continue;
    const args = copyJson(b.arguments);
    // Some providers sign their ids, longer than a tool call's id may be here. The replay keeps the original.
    const id = validToolIdentifier(b.id) ? b.id : 'call_' + createHash('sha256').update(b.id).digest('hex').slice(0, 32);
    if (b.argumentsError || !validToolIdentifier(b.name) || ids.has(id)
        || !isJsonObject(args) || Buffer.byteLength(JSON.stringify(b.arguments)) > MAX_TOOL_VALUE_BYTES || ids.size >= MAX_ROUND_CALLS)
      return { error: badCall };
    ids.add(id);
    calls.push({ callId: id, name: b.name, input: args });
    toolBlocks.push({ type: 'toolCall', id, name: b.name, arguments: args });
  }
  if ((msg.stopReason === 'toolUse') !== !!calls.length) return { error: badCall };
  const { input, output } = msg.usage;
  return { result: { reason: calls.length ? 'tools' : msg.stopReason === 'length' ? 'length' : 'done', calls,
    ...(calls.length ? { toolBlocks, replay: msg.content } : {}), usage: { input, output } } };
}

// Pi takes a request without an effort as one not to reason, and says so in the words of each API. Here it leaves that to the
// provider, so those words go. What the model thought still has to come back with its tool calls, to be sent on with them.
function withoutReasoning(payload: unknown, model: Model<Api>) {
  const { reasoning, reasoning_effort, reasoningEffort, enable_thinking, chat_template_args, thinking, config, ...body } = payload as { [field: string]: any };
  if (thinking?.type === 'adaptive') body.thinking = thinking;
  if (config) body.config = { ...config, thinkingConfig: undefined };
  if (model.reasoning && /^(azure-)?openai-responses$/.test(model.api)) body.include = ['reasoning.encrypted_content'];
  return body;
}

// Built-in accounts use Pi's own sign-in, refresh and transport, including its provider-specific
// URL, headers, request encoding and streaming format. Only text and tool calls cross the pipe.
async function* accountRound(input: PiInput, signal?: ModelSignal): PiStream {
  const { profile: id, file, req, endpoint } = input;
  if (!id || !file) return { error: 'No account. Sign in with M-x ai-login' };
  const asked = input.name + ' / ' + req.model, who = asked + ' — ';
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let status = 0;
  try {
    const store = piStore(file), models = piModels(store);
    const model = models.getModel(id, req.model!), group = piCatalog[id]?.groups.find(g => g.models.includes(req.model!));
    if (!model || !group) return { error: who + 'Pi does not know this model. Choose another with M-x ai-chat-menu' };
    // A token near its end is renewed and stored here. Pi finishes that even when this round is cancelled.
    const access = await models.getAuth(model, { signal: cancel.signal });
    if (!access) return { error: who + 'No account. Sign in with M-x ai-login' };
    const env = (await store.read(id, { signal: cancel.signal }))?.env as Record<string, string> | undefined;
    if (piOrigin(id, group.endpoint, name => env?.[name] || process.env[name]) !== endpoint)
      return { error: who + 'The endpoint changed. Choose the model again with M-x ai-chat-menu' };
    const origins = [endpoint, access.auth.baseUrl && new URL(access.auth.baseUrl).origin];
    const options: SimpleStreamOptions = {
      signal: cancel.signal, maxRetries: 0, transport: 'sse', timeoutMs: 120000, reasoning: req.effort as SimpleStreamOptions['reasoning'] || undefined,
      temperature: req.temperature, maxTokens: req.maxTokens, cacheRetention: 'none',
      onPayload: req.effort ? undefined : withoutReasoning,
      onResponse: response => { status = response.status; },
    };
    // Google's SDK takes no fetch; Pi refuses one there.
    if (!model.api.startsWith('google-')) options.fetch = async (target, init) => {
      const url = new URL(target instanceof Request ? target.url : String(target));
      if (!origins.includes(url.origin) || url.username || url.password) throw new Error('Pi recipient changed');
      const response = await globalThis.fetch(target, { ...init, redirect: 'manual' });
      status = response.status;
      return response;
    };
    yield { ready: true };
    signal?.throwIfAborted();
    const events = models.streamSimple(model, contextOf(req, model, true), options);
    let received = false;
    for await (const event of events) {
      if (!received && event.type !== 'start' && event.type !== 'error') {
        received = true;
        yield { received: true };
      }
      if (event.type === 'text_delta') yield { text: event.delta };
    }
    const message = await events.result();
    if (message.stopReason === 'error') {
      const text = message.errorMessage ?? '';
      status ||= Number(text.match(/\b[45]\d\d\b/)?.[0] ?? 0);
      return { error: modelProblem(asked, status, text), refused: refusedSetting(status, text, req) };
    }
    return result(message, false, asked);
  } catch (e) {
    const cause = e instanceof ModelsError ? e.cause : e;
    return { error: who + (cause instanceof PiStoreError ? cause.message
      : e instanceof ModelsError && e.code === 'oauth' ? 'The sign-in could not be renewed. Check the connection, or sign in again with M-x ai-login'
      : 'Could not start. Check the account with M-x ai-login') };
  } finally { signal?.removeEventListener('abort', stop); stop(); }
}

// Explicit custom endpoints retain the editor's checked HTTP path.
// Backpressure in both directions. The SDK cannot pull a byte until the owner
// has checked the actual send, accepted the response and run its receive hook.
export async function* piRound(input: PiInput, signal?: ModelSignal): PiStream {
  if (input.profile) return yield* accountRound(input, signal);
  const { endpoint, adapter, req } = input, asked = input.name + ' / ' + req.model;
  let ready = Promise.withResolvers<void>();
  let pending: ((chunk: string | null) => void) | undefined;
  const queue: { step: PiStep; resume(chunk: string | null): void }[] = [];
  function push(step: PiStep) {
    if (abort.signal.aborted) return Promise.resolve(null);
    return new Promise<string | null>(resume => { queue.push({ step, resume }); ready.resolve(); });
  }
  const abort = new AbortController();
  const fetch: typeof globalThis.fetch = async (_, init) => {
    if (typeof init?.body !== 'string') throw new Error('Unexpected Pi request');
    await push({ body: init.body });
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        // Drain deltas already parsed from the preceding chunk before
        // asking the host for another (possibly blocking) network read.
        await setImmediate();
        const chunk = await push({ read: true });
        if (chunk === null) controller.close();
        else controller.enqueue(new TextEncoder().encode(chunk));
      }
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
  };
  async function run() {
    const options: SimpleStreamOptions = { fetch, signal: abort.signal, maxRetries: 0, transport: 'sse',
      temperature: req.temperature, maxTokens: req.maxTokens, cacheRetention: 'none' };
    const anthropic = adapter === 'anthropic';
    const model = { id: req.model || '', name: req.model || '', provider: anthropic ? 'anthropic' : 'openai',
      baseUrl: new URL(endpoint).origin + (anthropic ? '' : '/v1'), reasoning: !!req.effort, input: ['text', 'image'] as ('text'|'image')[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 4096, // Anthropic wants a limit in every request
      api: anthropic ? 'anthropic-messages' : 'openai-completions' } as const;
    const context = normalizeContext(contextOf(req, model, false));
    options.apiKey = 'edwin-owner';
    if (anthropic) return (await import('@earendil-works/pi-ai/api/anthropic-messages')).stream(
      { ...model, api: 'anthropic-messages', compat: req.effort ? { forceAdaptiveThinking: true } : undefined }, context,
      { ...options, ...(req.effort ? { thinkingEnabled: true, effort: req.effort as AnthropicEffort } : {}) });
    const maxTokensField = model.baseUrl === 'https://api.openai.com/v1' ? 'max_completion_tokens' : 'max_tokens';
    return (await import('@earendil-works/pi-ai/api/openai-completions')).stream(
      { ...model, api: 'openai-completions', compat: { maxTokensField } }, context,
      { ...options, reasoningEffort: req.effort as OpenAICompletionsOptions['reasoningEffort'] || undefined });
  }
  // Serialize SDK input requests and output deltas even when the SDK reads ahead.
  const task = run().then(async events => {
    for await (const event of events) if (event.type === 'text_delta') void push({ text: event.delta });
    return result(await events.result(), true, asked);
  });
  void task.then(push, () => push({ error: modelProblem(asked, 0) }));
  try {
    for (;;) {
      if (!queue.length) await ready.promise;
      const { step, resume } = queue.shift()!;
      if (!queue.length) ready = Promise.withResolvers<void>();
      if ('result' in step || 'error' in step) return step;
      pending = resume;
      const value = yield step;
      resume(value);
    }
  } finally { abort.abort(); pending?.(null); for (const item of queue) item.resume(null); }
}
