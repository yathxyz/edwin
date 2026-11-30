// Wire codecs for an owner-approved OpenAI Chat Completions or Anthropic Messages round.
import { copyJson, isJsonObject } from './ai-tool-schema.mts';
import type { JsonObject } from './ai-tool-schema.mts';
import type { ChatBackend, ChatMessage, ModelRequest, RoundResult, ToolHistory, ToolHistoryBlock, Usage } from './ai-models.mts';

type ObjectData = Record<string, unknown>;
const object = (x: unknown): ObjectData | undefined => x !== null && typeof x === 'object' && !Array.isArray(x) ? x as ObjectData : undefined;
const list = (x: unknown): unknown[] => Array.isArray(x) ? x : [];
const nonempty = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
export const validToolIdentifier = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x);
export const parseJSON = <T = unknown,>(s: string): T | null => { try { return JSON.parse(s); } catch { return null; } };

type BodyMessage = { role: string; content?: string | ObjectData[] | null; tool_calls?: ObjectData[]; tool_call_id?: string };

export function chatBody(b: ChatBackend, origin: string, req: ModelRequest, maxCalls: number, fail: (reason: string) => never): ObjectData {
  const anthropic = b.adapter === 'anthropic', messages: BodyMessage[] = [];
  function append(m: BodyMessage) {
    const last = messages.at(-1);
    if (!anthropic || last?.role !== m.role) { messages.push(m); return; }
    if (typeof last.content === 'string' && typeof m.content === 'string') { last.content += '\n\n' + m.content; return; }
    const blocks = (content: BodyMessage['content']) => typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? [];
    last.content = [...blocks(last.content), ...blocks(m.content)];
  }
  const imageContent = (m: ChatMessage): ObjectData[] => (m.images ?? []).filter(im => im && typeof im.data === 'string').map(im => {
    const mime = typeof im.media_type === 'string' ? im.media_type : 'image/png';
    return anthropic ? { type: 'image', source: { type: 'base64', media_type: mime, data: im.data } }
      : { type: 'image_url', image_url: { url: `data:${mime};base64,${im.data}` } };
  });
  function appendHistory(history: ToolHistory) {
    if (history.blocks.length > 1024) fail('invalid tool history');
    const calls: Extract<ToolHistoryBlock, { type: 'toolCall' }>[] = [], ids = new Set<string>();
    for (const block of history.blocks) {
      if (block.type === 'text' && typeof block.text === 'string') continue;
      if (block.type !== 'toolCall') return fail('invalid tool history');
      if (!validToolIdentifier(block.id) || !validToolIdentifier(block.name) || ids.has(block.id) || calls.length >= maxCalls || !isJsonObject(block.arguments))
        fail('invalid tool history');
      ids.add(block.id);
      calls.push(block);
    }
    if (!calls.length || history.results.length !== calls.length || calls.some((c, i) => {
      const r = history.results[i];
      return c.id !== r.id || c.name !== r.name || typeof r.text !== 'string' || typeof r.isError !== 'boolean';
    })) fail('invalid tool history');
    if (anthropic) {
      append({ role: 'assistant', content: history.blocks.map(block => block.type === 'text' ? { type: 'text', text: block.text }
        : { type: 'tool_use', id: block.id, name: block.name, input: block.arguments }) });
      append({ role: 'user', content: history.results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.text, is_error: r.isError })) });
    } else {
      const text = history.blocks.map(block => block.type === 'text' ? block.text : '').join('');
      append({ role: 'assistant', content: text || null, tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) });
      for (const r of history.results) append({ role: 'tool', tool_call_id: r.id, content: r.text });
    }
  }
  const system = req.messages.filter(m => m.role === 'system').map(m => m.content).concat(req.system ? [req.system] : []).filter(Boolean).join('\n\n');
  if (system && !anthropic) append({ role: 'system', content: system });
  for (const m of req.messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.toolHistory) {
      if (m.role !== 'assistant') fail('invalid tool history');
      appendHistory(m.toolHistory);
      continue;
    }
    const text = typeof m.content === 'string' ? m.content : '';
    const images = m.role === 'user' ? imageContent(m) : [];
    append({ role: m.role, content: anthropic || images.length ? [...(text ? [{ type: 'text', text }] : []), ...images] : text });
  }
  if (anthropic && messages.at(-1)?.role !== 'user') append({ role: 'user', content: [{ type: 'text', text: 'Continue.' }] });
  const maxTokens = req.maxTokens || 4096;
  const body: ObjectData = { model: req.model, messages, stream: true };
  let temperature = req.temperature;
  if (anthropic) {
    body.max_tokens = maxTokens;
    if (system) body.system = system;
    if (req.effort) {
      body.thinking = { type: 'adaptive' };
      body.output_config = { effort: req.effort };
    }
  } else {
    const firstParty = origin === 'https://api.openai.com';
    const model = req.model ?? '', reasoning = /^(o\d|gpt-5)/i.test(model) && !/-chat/i.test(model);
    body[firstParty || reasoning ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
    body.stream_options = { include_usage: true };
    if (reasoning) temperature = undefined; // These models accept only provider-default sampling.
    if (req.effort) body.reasoning_effort = req.effort;
  }
  if (typeof temperature === 'number') body.temperature = temperature;
  if (req.tools.length) body.tools = req.tools.map(t => {
    const parameters = t.inputSchema || { type: 'object', properties: {} };
    const description = t.description || '';
    return anthropic ? { name: t.name, description, input_schema: parameters }
      : { type: 'function', function: { name: t.name, description, parameters } };
  });
  return body;
}

type TextBlock = { type: 'text'; parts: string[] };
type ToolBlock = { type: 'toolCall'; id: string; name: string; source?: unknown; parts: string[]; bytes: number; closed?: boolean };
type Block = TextBlock | ToolBlock | { type: 'thinking' };

/** Consume complete SSE records. Tool fragments are bounded, and only complete validated calls leave this codec. */
export class ChatStream {
  private reason: RoundResult['reason'] | null = null;
  private readonly blocks: Block[] = [];
  private readonly tools = new Map<number, ToolBlock>();
  private readonly anthropicBlocks = new Map<number, Block>();
  private textBlock: TextBlock | undefined;
  private ended = false;
  private inputSeen = false;
  private outputSeen = false;

  get complete(): boolean { return this.ended; }

  private readonly anthropic: boolean;
  private readonly local: boolean;
  private readonly usage: Usage;
  private readonly maxCalls: number;
  private readonly maxToolBytes: number;
  private readonly byteLength: (s: string) => number;
  private readonly fail: (reason: string) => never;
  constructor(anthropic: boolean, local: boolean, usage: Usage, maxCalls: number, maxToolBytes: number,
    byteLength: (s: string) => number, fail: (reason: string) => never) {
    this.anthropic = anthropic; this.local = local; this.usage = usage; this.maxCalls = maxCalls;
    this.maxToolBytes = maxToolBytes; this.byteLength = byteLength; this.fail = fail;
  }

  private invalid(): never { return this.fail('AI stream returned an invalid event'); }
  private text(text: string, block?: TextBlock): string | undefined {
    if (!text) return;
    if (this.local) {
      if (!block) {
        if (!this.textBlock) { this.textBlock = { type: 'text', parts: [] }; this.blocks.push(this.textBlock); }
        block = this.textBlock;
      }
      block.parts.push(text);
    }
    return text;
  }
  private addTool(index: number, id: string, name: string, source?: unknown): ToolBlock {
    if (!this.local) return this.fail('AI remote round unexpectedly stopped for tools');
    if (this.tools.has(index) || this.tools.size >= this.maxCalls || id.length > 64 || name.length > 64) return this.invalid();
    const block: ToolBlock = { type: 'toolCall', id, name, source, parts: [], bytes: 0 };
    this.tools.set(index, block);
    this.blocks.push(block);
    this.textBlock = undefined;
    return block;
  }
  private toolDelta(block: ToolBlock, args: string) {
    if (args) {
      if ((block.bytes += this.byteLength(args)) > this.maxToolBytes) return this.fail('AI round returned invalid tool blocks');
      block.parts.push(args);
    }
  }
  private usageOf(raw: unknown, input: string, output: string) {
    const value = object(raw);
    if (!value) return;
    const apply = (key: string, which: keyof Usage) => {
      const n = value[key];
      if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
        if (which === 'input') this.inputSeen = true;
        else this.outputSeen = true;
        this.usage[which] = n;
      }
    };
    apply(input, 'input'); apply(output, 'output');
  }
  private finishReason(reason: unknown) {
    if (reason === null || reason === undefined) return;
    if (this.reason !== null) return this.invalid();
    switch (reason) {
      case 'end_turn': case 'stop_sequence': case 'stop': this.reason = 'done'; break;
      case 'max_tokens': case 'length': this.reason = 'length'; break;
      case 'tool_use': case 'tool_calls': this.reason = 'tools'; break;
      default: this.fail('AI transport ended before a valid stop');
    }
  }
  private anthropicEvent(e: ObjectData): string | undefined {
    switch (e.type) {
      case 'ping': return;
      case 'message_start': this.usageOf(object(e.message)?.usage, 'input_tokens', 'output_tokens'); return;
      case 'message_delta':
        this.usageOf(e.usage, 'input_tokens', 'output_tokens'); this.finishReason(object(e.delta)?.stop_reason); return;
      case 'message_stop': this.ended = true; return;
      case 'content_block_start': {
        const index = eventIndex(e.index) ?? this.invalid(), c = object(e.content_block);
        if (!c || this.anthropicBlocks.has(index) || this.anthropicBlocks.size >= 1024) return this.invalid();
        let block: Block;
        if (c.type === 'thinking' || c.type === 'redacted_thinking') block = { type: 'thinking' };
        else if (c.type === 'text' && typeof c.text === 'string') {
          block = { type: 'text', parts: [] };
          if (this.local) this.blocks.push(block);
        } else if (c.type === 'tool_use' && typeof c.id === 'string' && typeof c.name === 'string') block = this.addTool(index, c.id, c.name, c.input);
        else return this.invalid();
        this.anthropicBlocks.set(index, block);
        if (block.type === 'text') return this.text(c.text as string, block);
        return;
      }
      case 'content_block_delta': {
        const d = object(e.delta), block = this.anthropicBlocks.get(eventIndex(e.index) ?? -1);
        if (!d || !block) return this.invalid();
        if (d.type === 'text_delta' && block.type === 'text' && typeof d.text === 'string') return this.text(d.text, block);
        if (d.type === 'input_json_delta' && block.type === 'toolCall' && !block.closed && typeof d.partial_json === 'string') { this.toolDelta(block, d.partial_json); return; }
        if ((d.type === 'thinking_delta' || d.type === 'signature_delta') && block.type === 'thinking' || d.type === 'citations_delta' && block.type === 'text') return;
        return this.invalid();
      }
      case 'content_block_stop': {
        const block = this.anthropicBlocks.get(eventIndex(e.index) ?? -1);
        if (!block) return this.invalid();
        if (block.type === 'toolCall') block.closed = true;
        return;
      }
      default: return; // Anthropic may add new top-level event types.
    }
  }
  private openAIEvent(e: ObjectData): string | undefined {
    this.usageOf(e.usage, 'prompt_tokens', 'completion_tokens');
    if (!Array.isArray(e.choices)) return this.invalid();
    const c = e.choices.find(c => object(c)?.index === 0) ?? e.choices[0];
    if (c === undefined) return;
    const choice = object(c) ?? this.invalid(), d = object(choice.delta);
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) this.finishReason(choice.finish_reason);
    if (!d) return;
    const text = typeof d.content === 'string' ? this.text(d.content) : undefined;
    for (const x of list(d.tool_calls)) {
      const call = object(x) ?? this.invalid(), fun = object(call.function);
      const index = eventIndex(call.index) ?? this.invalid();
      const id = call.id, name = fun?.name;
      let block = this.tools.get(index);
      if (!block) block = this.addTool(index, typeof id === 'string' ? id : '', typeof name === 'string' ? name : '');
      else {
        if (nonempty(id) && id !== block.id) block.id += id;
        if (nonempty(name) && name !== block.name) block.name += name;
        if (block.id.length > 64 || block.name.length > 64) return this.invalid();
      }
      if (fun?.arguments !== undefined && fun.arguments !== null) {
        if (typeof fun.arguments !== 'string') return this.invalid();
        this.toolDelta(block, fun.arguments);
      }
    }
    return text;
  }
  push(data: string): string | undefined {
    if (!this.anthropic && data === '[DONE]') { this.ended = true; return; }
    if (this.ended) return this.invalid();
    const e = object(parseJSON(data));
    if (!e) return this.invalid();
    if (e.type === 'error' || e.error !== undefined && e.error !== null) return this.fail('AI transport ended before a valid stop');
    return this.anthropic ? this.anthropicEvent(e) : this.openAIEvent(e);
  }
  result(maxPromptBytes: number): RoundResult {
    const reason = this.reason;
    if (!reason) return this.fail('AI stream ended without a provider stop');
    const usage = this.inputSeen || this.outputSeen ? this.usage : null;
    if (reason !== 'tools') return { reason, calls: [], usage };
    if (!this.local) return this.fail('AI remote round unexpectedly stopped for tools');
    if (!this.tools.size) return this.fail('AI round returned invalid tool blocks');
    const ids = new Set<string>(), toolBlocks: ToolHistoryBlock[] = [], calls: RoundResult['calls'] = [];
    let budget = maxPromptBytes;
    for (const block of this.blocks) {
      if (block.type === 'thinking') continue;
      if (block.type === 'text') {
        const text = block.parts.join('');
        if ((budget -= this.byteLength(text)) < 0) return this.fail('AI round returned invalid tool blocks');
        toolBlocks.push({ type: 'text', text });
        continue;
      }
      const { id, name } = block;
      if (this.anthropic && !block.closed || !validToolIdentifier(id) || !validToolIdentifier(name) || ids.has(id))
        return this.fail('AI round returned invalid tool blocks');
      let args: JsonObject;
      try {
        const json = copyJson(block.parts.length ? parseJSON(block.parts.join('')) : block.source);
        if (!isJsonObject(json) || (budget -= this.byteLength(JSON.stringify(json))) < 0) return this.fail('AI round returned invalid tool blocks');
        args = json;
      } catch { return this.fail('AI round returned invalid tool blocks'); }
      ids.add(id);
      toolBlocks.push({ type: 'toolCall', id, name, arguments: args });
      calls.push({ callId: id, name, input: args });
    }
    return { reason, calls, toolBlocks, usage };
  }
}
const eventIndex = (x: unknown): number | undefined => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : undefined;
