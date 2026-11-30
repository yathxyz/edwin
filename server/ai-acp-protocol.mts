/* ACP v1 on newline-delimited JSON-RPC. This peer owns one remote session and can
   report permission requests, but never provides filesystem or terminal methods. */

export const ACP_PROTOCOL_VERSION = 1;

export interface AcpPipe {
  write(text: string): void;
  next(): Promise<string | null>; // raw stdout chunks; null means EOF
  close(): void;
}

export type AcpMethod = keyof Params;
export type AcpParams<M extends AcpMethod> = Params[M];
export type AcpResult<M extends AcpMethod> = Results[M];
export type AcpRequestId = string | number;
export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
export type AcpPermissionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
export type AcpPermissionOption = Readonly<{ optionId: string; name: string; kind: AcpPermissionKind }>;
export type AcpPermissionRequest = Readonly<{
  type: 'permission';
  id: AcpRequestId;
  sessionId: string;
  toolCall: Readonly<JsonObject> & { readonly toolCallId: string };
  options: readonly AcpPermissionOption[];
}>;
export type AcpEvent = Readonly<{ type: 'text'; text: string }> | AcpPermissionRequest;

type JsonObject = Record<string, unknown>;
type SessionParams = { cwd: string; mcpServers: readonly [] };
type Params = {
  initialize: { protocolVersion: typeof ACP_PROTOCOL_VERSION; clientCapabilities?: Record<string, never> };
  'session/new': SessionParams;
  'session/load': SessionParams & { sessionId: string };
  'session/prompt': { sessionId: string; prompt: readonly [{ type: 'text'; text: string }] };
};
type Results = {
  initialize: JsonObject & {
    protocolVersion: typeof ACP_PROTOCOL_VERSION;
    agentCapabilities?: JsonObject & { loadSession?: boolean };
  };
  'session/new': JsonObject & { sessionId: string };
  'session/load': JsonObject;
  'session/prompt': JsonObject & { stopReason: AcpStopReason };
};

type ActiveCall = {
  method: AcpMethod;
  sessionId?: string;
  cancelled: boolean;
  pending?: AcpPermissionRequest;
};

const MAX_LINE = 256 * 1024;
const MAX_WIRE_PER_CALL = 4 * 1024 * 1024;
const MAX_MESSAGES_PER_CALL = 4096;
const MAX_TEXT_PER_PROMPT = 512 * 1024;
const MAX_PERMISSIONS_PER_PROMPT = 32;
const MAX_PERMISSION_LINE = 64 * 1024;
const MAX_OPTIONS = 16;
const MAX_METADATA = 512;
const MAX_JSON_DEPTH = 32;
const STOP_REASONS = new Set<unknown>(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
const PERMISSION_KINDS = new Set<unknown>(['allow_once', 'allow_always', 'reject_once', 'reject_always']);
const TOOL_KINDS = new Set<unknown>(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other']);
const TOOL_STATUSES = new Set<unknown>(['pending', 'in_progress', 'completed', 'failed']);
const METADATA_CONTROLS = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const TEXT_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

// Only host-authored errors may escape the transport. Neither wire errors nor
// process exceptions (which can include their input/output) are safe diagnostics.
class AcpError extends Error {}
const malformed = (): never => { throw new AcpError('Malformed ACP message'); };

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedJson(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(item => boundedJson(item, depth + 1));
  if (!object(value)) return false;
  for (const key in value) if (Object.hasOwn(value, key) && !boundedJson(value[key], depth + 1)) return false;
  return true;
}

function metadata(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_METADATA && !METADATA_CONTROLS.test(value);
}

function requestId(value: unknown): value is AcpRequestId {
  return typeof value === 'number' ? Number.isSafeInteger(value) : value === '' || metadata(value);
}

function toolLocation(value: unknown): boolean {
  if (!object(value) || typeof value.path !== 'string' || value.path.length === 0) return false;
  const line = value.line;
  return line == null || (typeof line === 'number' && Number.isSafeInteger(line) && line >= 0);
}

function permission(id: AcpRequestId, sessionId: string, params: unknown): AcpPermissionRequest {
  if (!object(params) || params.sessionId !== sessionId || !object(params.toolCall)) return malformed();
  const tool = params.toolCall;
  const toolCallId = tool.toolCallId;
  if (!metadata(toolCallId) ||
      (tool.title != null && typeof tool.title !== 'string') ||
      (tool.kind != null && !TOOL_KINDS.has(tool.kind)) ||
      (tool.status != null && !TOOL_STATUSES.has(tool.status)) ||
      (tool.content != null && (!Array.isArray(tool.content) || !tool.content.every(item => object(item) && metadata(item.type)))) ||
      (tool.locations != null && (!Array.isArray(tool.locations) || !tool.locations.every(toolLocation)))) return malformed();

  if (!Array.isArray(params.options) || params.options.length === 0 || params.options.length > MAX_OPTIONS) return malformed();
  const ids = new Set<string>();
  const options: AcpPermissionOption[] = [];
  for (const option of params.options) {
    if (!object(option) || !metadata(option.optionId) || !metadata(option.name) ||
        !PERMISSION_KINDS.has(option.kind) || ids.has(option.optionId)) return malformed();
    ids.add(option.optionId);
    options.push(Object.freeze({ optionId: option.optionId, name: option.name, kind: option.kind as AcpPermissionKind }));
  }
  return Object.freeze({ type: 'permission', id, sessionId, toolCall: Object.freeze(tool) as AcpPermissionRequest['toolCall'], options: Object.freeze(options) });
}

/** The full opaque tool call is for the approval UI, not a transcript or a tool dispatcher. */
export function acpPermissionPreview(request: AcpPermissionRequest, selectedOptionId?: string): string {
  return JSON.stringify({ selectedOptionId, toolCall: request.toolCall, options: request.options }, null, 2)
    .replace(/[\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
      c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

// Escape sequences may span ACP text chunks, so keep the escape state for the
// whole prompt. Even an unterminated control string is never displayed.
class PlainText {
  #state: 'text' | 'escape' | 'intermediate' | 'csi' | 'osc' | 'string' = 'text';
  #stringEscape = false;

  clean(text: string): string {
    if (this.#state === 'text' && !TEXT_CONTROLS.test(text)) return text;
    let out = '';
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      const code = text.charCodeAt(i);
      switch (this.#state) {
        case 'text':
          if (code === 0x1b) this.#state = 'escape';
          else if (code === 0x9b) this.#state = 'csi';
          else if (code === 0x9d) this.#state = 'osc';
          else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) this.#state = 'string';
          else if (!TEXT_CONTROLS.test(c)) out += c;
          break;
        case 'escape':
          if (c === '[') this.#state = 'csi';
          else if (c === ']') this.#state = 'osc';
          else if (c === 'P' || c === 'X' || c === '^' || c === '_') this.#state = 'string';
          else if (code >= 0x20 && code <= 0x2f) this.#state = 'intermediate';
          else if (code !== 0x1b) {
            this.#state = 'text';
            if (code < 0x30 || code > 0x7e) i--;
          }
          break;
        case 'intermediate':
        case 'csi':
          if (code === 0x1b) this.#state = 'escape';
          else if (code >= (this.#state === 'csi' ? 0x40 : 0x30) && code <= 0x7e) this.#state = 'text';
          break;
        case 'osc':
        case 'string':
          if (code === 0x9c || (this.#state === 'osc' && code === 0x07) || (this.#stringEscape && c === '\\')) this.#state = 'text';
          this.#stringEscape = code === 0x1b;
          break;
      }
    }
    return out;
  }
}

export class AcpPeer {
  #pipe: AcpPipe;
  #closed = false;
  #initialized = false;
  #loadSession = false;
  #sessionId?: string;
  #active?: ActiveCall;
  #nextId = 1;
  #chunk = '';
  #offset = 0;

  constructor(pipe: AcpPipe) { this.#pipe = pipe; }

  #send(message: JsonObject): void {
    let line: string;
    try { line = JSON.stringify(message); }
    catch { throw new AcpError('Invalid ACP request'); }
    if (line.length > MAX_LINE) throw new AcpError('ACP request exceeds the message limit');
    try { this.#pipe.write(line + '\n'); }
    catch {
      this.close();
      throw new AcpError('ACP transport failed');
    }
  }

  async #line(): Promise<string> {
    let parts: string[] | undefined;
    let length = 0;
    for (;;) {
      if (this.#offset === this.#chunk.length) {
        const chunk = await this.#pipe.next();
        if (this.#closed) throw new AcpError('ACP peer is closed');
        if (chunk === null) throw new AcpError(length ? 'Truncated ACP message' : 'ACP peer disconnected');
        if (typeof chunk !== 'string' || chunk.length === 0 || chunk.length > MAX_WIRE_PER_CALL) return malformed();
        this.#chunk = chunk;
        this.#offset = 0;
      }
      const lf = this.#chunk.indexOf('\n', this.#offset);
      const end = lf === -1 ? this.#chunk.length : lf;
      length += end - this.#offset;
      if (length > MAX_LINE) throw new AcpError('ACP message exceeds the message limit');
      const part = this.#chunk.slice(this.#offset, end);
      this.#offset = lf === -1 ? end : end + 1;
      if (lf !== -1 && parts === undefined) return part;
      (parts ??= []).push(part);
      if (lf !== -1) return parts.join('');
    }
  }

  #prepare(method: AcpMethod, params: Params[AcpMethod]): JsonObject {
    if (!object(params)) throw new AcpError('Invalid ACP request');
    const fields: JsonObject = params;
    switch (method) {
      case 'initialize':
        if (!this.#initialized && fields.protocolVersion === ACP_PROTOCOL_VERSION) {
          // This client has no optional capabilities or MCP servers to advertise.
          return { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} };
        }
        break;
      case 'session/new':
      case 'session/load':
        if (!this.#initialized || this.#sessionId !== undefined || typeof fields.cwd !== 'string' ||
            fields.cwd.length === 0 || !Array.isArray(fields.mcpServers) || fields.mcpServers.length !== 0) break;
        if (method === 'session/new') return { cwd: fields.cwd, mcpServers: [] };
        if (this.#loadSession && metadata(fields.sessionId)) return { cwd: fields.cwd, mcpServers: [], sessionId: fields.sessionId };
        break;
      case 'session/prompt': {
        const prompt = fields.prompt;
        if (this.#sessionId !== undefined && fields.sessionId === this.#sessionId && Array.isArray(prompt) && prompt.length === 1 &&
            object(prompt[0]) && prompt[0].type === 'text' && typeof prompt[0].text === 'string' && prompt[0].text.length <= MAX_LINE) {
          return { sessionId: this.#sessionId, prompt: [{ type: 'text', text: prompt[0].text }] };
        }
        break;
      }
    }
    throw new AcpError('Invalid ACP request or session state');
  }

  #result(method: AcpMethod, call: ActiveCall, result: unknown): Results[AcpMethod] {
    if (!object(result)) return malformed();
    switch (method) {
      case 'initialize': {
        if (result.protocolVersion !== ACP_PROTOCOL_VERSION) throw new AcpError('Incompatible ACP protocol version');
        const caps = result.agentCapabilities;
        if (caps !== undefined && (!object(caps) || (caps.loadSession !== undefined && typeof caps.loadSession !== 'boolean'))) return malformed();
        this.#initialized = true;
        this.#loadSession = object(caps) && caps.loadSession === true;
        break;
      }
      case 'session/new':
        if (!metadata(result.sessionId)) return malformed();
        this.#sessionId = result.sessionId;
        break;
      case 'session/load':
        this.#sessionId = call.sessionId;
        break;
      case 'session/prompt':
        if (!STOP_REASONS.has(result.stopReason)) return malformed();
        break;
    }
    return result;
  }

  call<M extends AcpMethod>(method: M, params: AcpParams<M>): AsyncGenerator<AcpEvent, AcpResult<M>, void>;
  async *call(method: AcpMethod, params: AcpParams<AcpMethod>): AsyncGenerator<AcpEvent, AcpResult<AcpMethod>, void> {
    if (this.#closed) throw new AcpError('ACP peer is closed');
    if (this.#active) throw new AcpError('An ACP call is already active');
    const payload = this.#prepare(method, params);
    const call: ActiveCall = { method, sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined, cancelled: false };
    this.#active = call;
    const id = this.#nextId++;
    let seenRequests: Set<AcpRequestId> | undefined;
    let plain: PlainText | undefined;
    let settled = false;
    let permissions = 0;
    let wire = 0;
    let output = 0;
    try {
      this.#send({ jsonrpc: '2.0', id, method, params: payload });
      for (let messages = 0; messages < MAX_MESSAGES_PER_CALL; messages++) {
        if (this.#closed) throw new AcpError('ACP peer is closed');
        const line = await this.#line();
        wire += line.length + 1;
        if (wire > MAX_WIRE_PER_CALL) throw new AcpError('ACP call exceeds the message budget');
        let message: unknown;
        try { message = JSON.parse(line); }
        catch { return malformed(); }
        if (!object(message) || message.jsonrpc !== '2.0' || !boundedJson(message)) return malformed();
        const hasId = Object.hasOwn(message, 'id');
        const hasError = Object.hasOwn(message, 'error');
        const hasResult = Object.hasOwn(message, 'result');
        if (Object.hasOwn(message, 'method')) {
          if (hasResult || hasError || typeof message.method !== 'string' || message.method.length === 0 ||
              (message.params !== undefined && !object(message.params) && !Array.isArray(message.params))) return malformed();
          const incoming = message.params;
          if (hasId) {
            const request = message.id;
            if (!requestId(request) || (seenRequests ??= new Set()).has(request)) return malformed();
            seenRequests.add(request);
            if (message.method !== 'session/request_permission') {
              this.#send({ jsonrpc: '2.0', id: request, error: { code: -32601, message: 'Method not found' } });
              continue;
            }
            if (method !== 'session/prompt' || call.sessionId === undefined) return malformed();
            if (++permissions > MAX_PERMISSIONS_PER_PROMPT || line.length > MAX_PERMISSION_LINE) throw new AcpError('ACP permission budget exhausted');
            const event = permission(request, call.sessionId, incoming);
            call.pending = event;
            if (call.cancelled) this.answerPermission(event, null);
            else {
              yield event;
              if (call.pending) throw new AcpError('ACP permission request was not answered');
            }
            continue;
          }
          if (message.method !== 'session/update') continue;
          if (!object(incoming) || !metadata(incoming.sessionId) || !object(incoming.update) || !metadata(incoming.update.sessionUpdate)) return malformed();
          if (call.sessionId !== undefined && incoming.sessionId !== call.sessionId) return malformed();
          // In particular, session/load replays history; it is not live prompt output.
          if (method !== 'session/prompt' || call.cancelled || incoming.update.sessionUpdate !== 'agent_message_chunk') continue;
          const content = incoming.update.content;
          if (!object(content) || content.type !== 'text' || typeof content.text !== 'string') return malformed();
          output += content.text.length;
          if (output > MAX_TEXT_PER_PROMPT) throw new AcpError('ACP prompt exceeds the output budget');
          const text = (plain ??= new PlainText()).clean(content.text);
          if (text) yield { type: 'text', text };
          continue;
        }
        if (!hasId || message.id !== id || hasError === hasResult || Object.hasOwn(message, 'params')) return malformed();
        if (hasError) {
          if (!object(message.error) || typeof message.error.code !== 'number' ||
              !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string') return malformed();
          settled = true;
          throw new AcpError('ACP peer rejected the request');
        }
        const result = this.#result(method, call, message.result);
        settled = true;
        return result;
      }
      throw new AcpError('ACP call exceeds the message budget');
    } catch (error) {
      if (error instanceof AcpError) throw error;
      throw new AcpError('ACP transport failed');
    } finally {
      if (!settled) this.close();
      this.#active = undefined;
    }
  }

  answerPermission(request: AcpPermissionRequest, optionId: string | null): void {
    const call = this.#active;
    if (this.#closed || !call || call.pending !== request) throw new AcpError('No matching ACP permission request');
    if (optionId !== null && (call.cancelled || !request.options.some(option => option.optionId === optionId && option.kind === 'allow_once'))) {
      throw new AcpError('ACP permission option is not available');
    }
    call.pending = undefined;
    const outcome = optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId };
    this.#send({ jsonrpc: '2.0', id: request.id, result: { outcome } });
  }

  cancel(sessionId: string): void {
    const call = this.#active;
    if (this.#closed || call?.method !== 'session/prompt' || call.sessionId !== sessionId || call.cancelled) return;
    call.cancelled = true;
    this.#send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    if (call.pending) this.answerPermission(call.pending, null);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#chunk = '';
    this.#offset = 0;
    if (this.#active) this.#active.pending = undefined;
    try { this.#pipe.close(); } catch { /* The peer is already closed. */ }
  }
}
