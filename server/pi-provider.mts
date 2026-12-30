import fs from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { piCatalog } from './pi-catalog.mts';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import type { Context, Model, Api, AssistantMessage, SimpleStreamOptions, Credential, AnthropicEffort, OpenAICompletionsOptions } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { copyJson, isJsonObject } from './ai-tool-schema.mts';
import { validToolIdentifier, MAX_ROUND_CALLS, MAX_TOOL_VALUE_BYTES, piOrigin, usablePiEntry } from './ai-models.mts';
import type { PiInput, PiStep, PiStream, ToolHistoryBlock, ModelRequest, ModelSignal } from './ai-models.mts';

export function readPiFile(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 1024 * 1024)
      throw new Error('Pi auth.json must be a private regular file owned by the editor user');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

function contextOf(req: ModelRequest, model: Model<Api>): Context {
  const messages: Context['messages'] = [], timestamp = Date.now();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const usage = { ...cost, totalTokens: 0, cost };
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const history = m.toolHistory;
      messages.push({ role: 'assistant', content: history?.blocks ?? [{ type: 'text', text: m.content }],
        api: model.api, provider: model.provider, model: model.id, usage, stopReason: history ? 'toolUse' : 'stop', timestamp });
      for (const r of history?.results ?? []) messages.push({ role: 'toolResult', toolCallId: r.id, toolName: r.name,
        content: [{ type: 'text', text: r.text }], isError: r.isError, timestamp });
    } else if (m.role === 'user') {
      const images = (m.images ?? []).map(im => ({ type: 'image' as const, data: im.data, mimeType: im.media_type || 'image/png' }));
      messages.push({ role: 'user', content: images.length ? [{ type: 'text', text: m.content }, ...images] : m.content, timestamp });
    }
  }
  const systemPrompt = [...req.messages.filter(m => m.role === 'system').map(m => m.content), req.system].filter(Boolean).join('\n\n');
  const tools = req.tools.map(t => ({ name: t.name, description: t.description ?? '', parameters: t.inputSchema ?? { type: 'object', properties: {} } }));
  return { messages, systemPrompt: systemPrompt || undefined, tools: tools.length ? tools as Context['tools'] : undefined };
}

function result(msg: AssistantMessage, requireStop: boolean): Extract<PiStep, { result: unknown } | { error: string }> {
  const toolBlocks: ToolHistoryBlock[] = [], ids = new Set<string>();
  const calls = [];
  if (msg.stopReason === 'error' || msg.stopReason === 'aborted' || (requireStop && !msg.rawStopReason))
    return { error: 'AI transport ended before a valid stop' };
  for (const b of msg.content) {
    if (b.type === 'text') toolBlocks.push({ type: 'text', text: b.text });
    if (b.type !== 'toolCall') continue;
    const args = copyJson(b.arguments);
    if (b.argumentsError || !validToolIdentifier(b.id) || !validToolIdentifier(b.name) || ids.has(b.id)
        || !isJsonObject(args) || Buffer.byteLength(JSON.stringify(b.arguments)) > MAX_TOOL_VALUE_BYTES || ids.size >= MAX_ROUND_CALLS)
      return { error: 'AI round returned invalid tool blocks' };
    ids.add(b.id);
    calls.push({ callId: b.id, name: b.name, input: args });
    toolBlocks.push({ type: 'toolCall', id: b.id, name: b.name, arguments: args });
  }
  if ((msg.stopReason === 'toolUse') !== !!calls.length) return { error: 'AI round returned invalid tool blocks' };
  const { input, output } = msg.usage;
  return { result: { reason: calls.length ? 'tools' : msg.stopReason === 'length' ? 'length' : 'done', calls,
    ...(calls.length ? { toolBlocks } : {}), usage: { input, output } } };
}

// Built-in accounts use Pi's own transport, including its provider-specific
// URL, headers, request encoding and streaming format. Only text crosses the pipe.
async function* accountRound(input: PiInput, signal?: ModelSignal): PiStream {
  const { profile: id, file, req, endpoint } = input;
  if (!id || !file) return { error: 'Missing Pi account' };
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  signal?.addEventListener('abort', stop, { once: true });
  let status = 0;
  try {
    const stored: Credential = JSON.parse(readPiFile(file))[id];
    if (!usablePiEntry(id, stored, piCatalog)) return { error: 'Renew this account with M-x microagent-login' };
    const credentials = new InMemoryCredentialStore();
    await credentials.modify(id, async () => stored.type === 'oauth' ? { ...stored, refresh: '' } : stored);
    const models = builtinModels({ credentials, authContext: { env: async () => undefined, fileExists: async () => false } });
    const model = models.getModel(id, req.model!);
    const group = piCatalog[id].groups.find(g => g.models.includes(req.model!));
    if (!model || !group || piOrigin(id, group.endpoint, stored) !== endpoint)
      return { error: 'Pi model or endpoint changed. Choose Model again.' };
    const options: SimpleStreamOptions = {
      signal: cancel.signal, maxRetries: 0, transport: 'sse', timeoutMs: 120000,
      temperature: req.temperature, maxTokens: req.maxTokens, cacheRetention: 'none',
      onResponse: response => { status = response.status; },
      fetch: async (target, init) => {
        const url = new URL(target instanceof Request ? target.url : String(target));
        if (url.origin !== endpoint || url.username || url.password) throw new Error('Pi recipient changed');
        const response = await globalThis.fetch(target, { ...init, redirect: 'manual' });
        status = response.status;
        return response;
      },
    };
    yield { ready: true };
    signal?.throwIfAborted();
    const events = models.streamSimple(model, contextOf(req, model), options);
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
      const problem = status === 401 ? 'Sign in again with M-x microagent-login'
        : status === 403 ? 'This account cannot access the model'
        : status === 429 ? 'Rate or usage limit reached'
        : /model.*(supported|available|exist|found)/i.test(message.errorMessage || '') ? 'Model unavailable for this account. Choose another with M-x microagent-model'
        : status >= 400 ? 'Provider rejected the request' : 'Pi could not complete the stream. Check the connection and model';
      return { error: id + ' / ' + model.id + (status >= 400 ? ' (HTTP ' + status + ')' : '') + ' — ' + problem };
    }
    return result(message, false);
  } catch {
    return { error: id + ' could not start. Check the account and M-x microagent-model.' };
  } finally { signal?.removeEventListener('abort', stop); stop(); }
}

// Explicit custom endpoints retain the editor's checked HTTP path.
// Backpressure in both directions. The SDK cannot pull a byte until the owner
// has checked the actual send, accepted the response and run its receive hook.
export async function* piRound(input: PiInput, signal?: ModelSignal): PiStream {
  if (input.profile) return yield* accountRound(input, signal);
  const { endpoint, adapter, req } = input;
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
      temperature: req.temperature, maxTokens: req.maxTokens ?? 4096, cacheRetention: 'none' };
    const anthropic = adapter === 'anthropic';
    const model = { id: req.model || '', name: req.model || '', provider: anthropic ? 'anthropic' : 'openai',
      baseUrl: new URL(endpoint).origin + (anthropic ? '' : '/v1'), reasoning: !!req.effort, input: ['text', 'image'] as ('text'|'image')[],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: options.maxTokens!,
      api: anthropic ? 'anthropic-messages' : 'openai-completions' } as const;
    const context = normalizeContext(contextOf(req, model));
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
    return result(await events.result(), true);
  });
  void task.then(push, () => push({ error: 'Pi AI request failed' }));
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
