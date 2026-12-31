/// <reference path="../src/ai-backends.d.ts" />
// Registry, credentials and the owner-approved streaming transport shared by edwind and native Edwin.
import type { JsonObject } from './ai-tool-schema.mts';
import type { ModelBackendConfig, ModelsConfig } from './main.mts';

export const validToolIdentifier = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x);
export const parseJSON = <T = unknown,>(s: string): T | null => { try { return JSON.parse(s); } catch { return null; } };
export const MAX_CONCURRENT = 4;                     // R12.13
export const REQUEST_DEADLINE_MS = 10 * 60 * 1000;   // R12.13
export const RETRY_ATTEMPTS = 3;                     // R12.13
export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;     // R12.7
export const MAX_ROUND_CALLS = 64;
export const MAX_TOOL_VALUE_BYTES = 128 * 1024;
export const MAX_TOOL_ROUNDS = 8;
export const INFILL_DEADLINE_MS = 30_000;
export const DEFAULT_TIERS = { default: 'claude-opus-5-5', quick: 'claude-haiku-5-5' }; // R12.3, R12.6
export const CREDENTIAL_NAME = /^[a-z0-9-]{1,32}$/;   // the names nix/module.nix accepts
const INFILL_TOKENS = 256, INFILL_OUTPUT_BYTES = 8 * 1024, INFILL_WIRE_BYTES = 256 * 1024;
const CHAT_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_REPLAYS = 64;
export const RETRY_STATUS = new Set([429, 503, 529]);
/** What went wrong and what to do about it. The provider's own text is only looked at, never repeated: it can hold secrets. */
export function modelProblem(who: string, status: number, text = ''): string {
  const other = 'Choose another model with M-x ai-chat-menu';
  return who + (status >= 400 ? ` (HTTP ${status})` : '') + ' — ' + (
    status === 401 ? 'The sign-in or key was refused. Sign in again with M-x ai-login, or check the key of your own backend'
    : status === 429 ? 'Rate or usage limit reached. Wait, or choose another model with M-x ai-chat-menu'
    : status >= 400 && /support[^.]*\b(?:tool|function)|\b(?:tool|function)[^.]*support/i.test(text) ? 'This model does not accept tools. Turn them off, or choose another model with M-x ai-chat-menu'
    : status === 404 || /model.*(?:support|available|exist|found)/i.test(text) ? 'The provider does not offer this model to this account. ' + other
    : status === 403 ? 'This account may not use the model. ' + other
    : status >= 500 ? 'The provider is failing. Try again later'
    : status >= 400 ? 'The provider refused the request. ' + other
    : 'The answer broke off. Check the connection and send again');
}
const SETTINGS = ['temperature', 'effort'] as const;
type Setting = typeof SETTINGS[number];
/** The setting that a model refused, if the provider's answer names one that was sent. */
export function refusedSetting(status: number, text: string, req: ModelRequest): Setting | undefined {
  if (status !== 400 && status !== 422) return undefined;
  return req.temperature !== undefined && /temperature/i.test(text) ? 'temperature'
    : req.effort && /effort|reasoning|thinking/i.test(text) ? 'effort' : undefined;
}
export const retryAfterMs = (h: string | undefined): number | null => {
  if (!h) return null;
  const n = Number(h); if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h); return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
};

export type Backend = EdAIBackend<EdAIDaemonAdapter, Credential | false>;
export type ChatBackend = EdAIBackend<EdAIHttpAdapter, Credential | false>;
export type InfillBackend = EdAIBackend<'llama-infill', Credential | false>;
export type Tiers = Record<string, string>;
export interface ImageInput { data: string; media_type?: string }
export interface ChatMessage { role: string; content: string; images?: ImageInput[]; toolHistory?: ToolHistory }
export interface ToolSpec { name: string; description?: string; inputSchema?: unknown }
export interface ModelRequest {
  model: string | null; tier: string; messages: ChatMessage[]; tools: ToolSpec[];
  maxTokens?: number; effort?: string | null; temperature?: number;
}
export interface InfillRequest {
  model: string | null; tier: string;
  prefix: string; suffix: string; context: ChatMessage[];
  maxTokens?: number; temperature?: number;
}
export interface ToolCallRequest { callId: string; name: string; input: unknown }
export interface ToolHistory {
  blocks: ToolHistoryBlock[];
  results: { id: string; name: string; text: string; isError: boolean }[];
  replay?: unknown;
}
export type ToolHistoryBlock = { type: 'text'; text: string } | { type: 'toolCall'; id: string; name: string; arguments: JsonObject };
export interface Usage { input: number; output: number }
export interface RoundResult {
  reason: 'done' | 'length' | 'tools';
  calls: (Omit<ToolCallRequest, 'input'> & { input: JsonObject })[];
  toolBlocks?: ToolHistoryBlock[];
  usage: Usage | null;
  /** The model's message as Pi received it, with signed ids and reasoning. It stays in ProviderModels. */
  replay?: unknown;
  /** Settings that the model refused, so that this answer came without them. Named once for each value. */
  ignored?: string[];
}
export class RoundDelta {
  declare readonly text: string;
  constructor(text: string) { this.text = text; }
}
// Headers were accepted. The owner must recheck its receive boundary before pulling again.
export const ROUND_RECEIVE = Symbol('ai-round-receive');
export type RoundStream = AsyncGenerator<RoundDelta | typeof ROUND_RECEIVE, RoundResult>;

/** An opaque handle: only the file name and its exact origin, never the key. */
export class Credential {
  declare readonly name: string; declare readonly origin: string | null;
  constructor(name: string, origin: string | null) { this.name = name; this.origin = origin; Object.freeze(this); }
  __print() { return `#<credential ${this.name}>`; }
  toString() { return this.__print(); }
  toJSON() { return this.__print(); }
  [Symbol.for('nodejs.util.inspect.custom')]() { return this.__print(); }
}
export function readCredentialSecret(name: string, read: (name: string) => string | null): string | null {
  if (!CREDENTIAL_NAME.test(name)) return null;
  try { return read(name)?.trim() || null; } catch { return null; }
}
export const isLoopbackHost = (hostname: string) => hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
export const isChatBackend = (b: EdAIBackend): b is ChatBackend => b.adapter === 'anthropic' || b.adapter === 'openai-chat';

export interface ModelURL {
  href: string; origin: string; host: string; hostname: string; protocol: string;
  pathname: string; search: string; hash: string; username: string; password: string;
}
export interface ModelSignal {
  readonly aborted: boolean;
  throwIfAborted(): void;
  addEventListener(type: 'abort', fn: () => void, options: { once: true }): void;
  removeEventListener(type: 'abort', fn: () => void): void;
}
export interface ModelHttpRequest {
  url: string; method: string; headers: Record<string, string>; body: string;
  deadline: number; maxBytes: number; fixedLoopback: boolean; signal: ModelSignal;
}
export interface ModelHttpResponse {
  status: number;
  headers: Record<string, string | undefined>;
  next(): Promise<string | null>;
  cancel(): void;
}
export type PiCatalog = Record<string, {
  /** What the provider is called wherever it is named. */
  name: string;
  /** Pi's words for the account and the key that the provider takes, or null. */
  oauth: string | null; key: string | null; env: string[];
  groups: { endpoint: string; models: string[] }[];
}>;
/** ChatGPT, then OpenAI, then the others. */
const piRank = (id: string) => id === 'openai-codex' ? 0 : id === 'openai' ? 1 : 2;
/** What ai-login offers: the words for it, the provider and the kind of account. */
export function piLogins(catalog: PiCatalog): { label: string; id: string; type: 'oauth' | 'api_key' }[] {
  return Object.entries(catalog).sort(([a], [b]) => piRank(a) - piRank(b)).flatMap(([id, { name, oauth, key }]) => {
    const label = (kind: string) => oauth && key ? `${name} (${kind})` : name;
    return [
      ...oauth && id !== 'openai' ? [{ label: label('account'), id, type: 'oauth' as const }] : [], // a ChatGPT account has its own line
      ...key ? [{ label: label('key'), id, type: 'api_key' as const }] : [],
    ];
  });
}
/** Whether an entry of Pi's auth.json is an account for this provider. Whether it still works is known only at the send. */
function piAccount(id: string, entry: unknown, catalog: PiCatalog): boolean {
  if (!entry || typeof entry !== 'object' || !Object.hasOwn(catalog, id)) return false;
  const { type, key } = entry as Record<string, unknown>;
  return type === 'oauth' ? !!catalog[id].oauth : type === 'api_key' && !!catalog[id].key && !/^\s*!|sk-ant-oat/.test(String(key));
}

// These endpoints depend on account-specific settings, absent from Pi's catalog.
export function piOrigin(id: string, endpoint: string, env: (name: string) => string | undefined): string {
  if (id === 'azure') {
    const url = env('AZURE_OPENAI_BASE_URL')?.trim(), resource = env('AZURE_OPENAI_RESOURCE_NAME');
    if (url) return url.match(/^https:\/\/[a-z0-9-]+\.(?:openai|cognitiveservices|ai)\.azure\.com(?=\/|$)/i)?.[0] ?? '';
    return resource && /^[a-z0-9-]+$/i.test(resource) ? 'https://' + resource + '.openai.azure.com' : '';
  }
  if (id === 'google-vertex') {
    const loc = env('GOOGLE_CLOUD_LOCATION') || 'global';
    if (!/^[a-z0-9-]+$/i.test(loc)) return '';
    return loc === 'global' ? 'https://aiplatform.googleapis.com' : endpoint.replace('{location}', loc);
  }
  return endpoint;
}
export interface PiInput {
  /** What the backend is called in messages. */
  name: string;
  profile?: string; file?: string; endpoint: string; adapter: EdAIHttpAdapter; req: ModelRequest;
}
type PiEnd = { result: RoundResult } | { error: string; refused?: Setting };
export type PiStep = { body: string } | { ready: true } | { received: true } | { read: true } | { text: string } | PiEnd;
export type PiStream = AsyncGenerator<Exclude<PiStep, PiEnd>, PiEnd, string | null>;
export interface ModelsPlatform {
  piFile: string;
  piCatalog: PiCatalog;
  piMetadata(): string | null;
  env(name: string): string | undefined;
  piRound(input: PiInput, signal: ModelSignal): PiStream;
  parseUrl(url: string): ModelURL | null;
  byteLength(text: string): number;
  readCredential(name: string): string | null;
  // One request only; never follow redirects. Return headers without consuming the response and
  // interrupt even a pending open or read on abort. Deliver bounded, incrementally decoded UTF-8.
  open(request: ModelHttpRequest): Promise<ModelHttpResponse>;
  sleep(ms: number, signal: ModelSignal): Promise<void>;
  error(kind: string, message: string, irritants?: unknown[]): unknown;
  warn?(backend: string, reason: string): void;
  retry?(backend: string, status: number, attempt: number, waitMs: number): void;
}
export interface ModelRoundOptions {
  checkSend(): void;
  signal: ModelSignal;
  deadline: number;
}

export function checkModelUrl<U extends ModelURL>(url: string, who: string, parse: (url: string) => U | null, error: ModelsPlatform['error']): U {
  if (!/^https?:\/\/[^/?#\\]/i.test(url) || /[\\\p{Cc}\p{Cf}\p{Cs}\s]/u.test(url))
    throw error('http-error', `${who}: expected an absolute HTTP(S) URL without whitespace or user information`);
  if (/^https?:\/\/[^/?#]*@/i.test(url)) throw error('http-error', `${who}: credentials do not belong in URLs`);
  let u: U | null;
  try { u = parse(url); } catch { u = null; }
  if (!u) throw error('http-error', `${who}: invalid URL`);
  if (u.username || u.password) throw error('http-error', `${who}: credentials do not belong in URLs`);
  if (u.protocol === 'http:') {
    if (!isLoopbackHost(u.hostname)) throw error('http-error', `${who}: plain http is allowed to loopback only (${u.host})`);
  } else if (u.protocol !== 'https:') throw error('http-error', `${who}: ${u.protocol} is not http or https`);
  return u;
}

interface GateTicket { promise: Promise<void>; cancel: () => void }
interface WaitingTicket extends GateTicket { resolve: () => void; granted: boolean }
export class Gate {
  busy = 0;
  private readonly waiters: WaitingTicket[] = [];
  private readonly n: number;
  constructor(n: number) { this.n = n; }
  // cancel() withdraws a waiter, or returns a granted slot the holder will not use.
  acquire(): GateTicket {
    if (this.busy < this.n) { this.busy++; let held = true; return { promise: Promise.resolve(), cancel: () => { if (held) { held = false; this.release(); } } }; }
    const t = {} as WaitingTicket; t.granted = false; t.promise = new Promise<void>(r => { t.resolve = r; }); this.waiters.push(t);
    t.cancel = () => { const i = this.waiters.indexOf(t); if (i >= 0) this.waiters.splice(i, 1); else if (t.granted) { t.granted = false; this.release(); } };
    return t;
  }
  release() { const w = this.waiters.shift(); if (w) { w.granted = true; w.resolve(); } else this.busy = Math.max(0, this.busy - 1); }
  get queued() { return this.waiters.length; }
}

/* SSE lines and records can cross chunks, including between a CR and LF. */
class SseParser {
  private readonly parts: string[] = [];
  private readonly data: string[] = [];
  private skipLF = false;

  *push(chunk: string): Generator<string> {
    let at = this.skipLF && chunk.startsWith('\n') ? 1 : 0;
    const breaks = /\r\n|[\r\n]/g;
    this.skipLF = false;
    breaks.lastIndex = at;
    for (let br; (br = breaks.exec(chunk));) {
      const piece = chunk.slice(at, br.index);
      at = breaks.lastIndex;
      let line = piece;
      if (this.parts.length) {
        this.parts.push(piece);
        line = this.parts.join('');
        this.parts.length = 0;
      }
      if (!line) {
        if (this.data.length) {
          const event = this.data.join('\n');
          this.data.length = 0;
          yield event;
        }
      } else if (line === 'data') this.data.push('');
      else if (line.startsWith('data:')) this.data.push(line.slice(line[5] === ' ' ? 6 : 5));
      this.skipLF = at === chunk.length && br[0] === '\r';
    }
    if (at < chunk.length) this.parts.push(chunk.slice(at));
  }
}

// Keep line breaks/indentation but do not render terminal, bidi or other format controls.
const safeInsertion = (s: string) => s.replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '');
const badHeaderValue = /[^\t\x20-\x7e\x80-\xff]/;

/** The model refused this setting before it answered anything. */
class Refused {
  declare readonly setting: Setting;
  constructor(setting: Setting) { this.setting = setting; }
}

export class ProviderModels {
  private readonly profiles = new WeakMap<EdAIBackend, string>();
  /** Providers that Pi can use without a stored account: variables and cloud files around this process. */
  ambient: readonly string[] = [];
  private readonly refused = new Set<string>();
  private readonly replays = new Map<string, unknown>();
  readonly credentials = new Map<string, string>();
  readonly backends: ReadonlyMap<string, Backend>;
  private readonly registered = new WeakSet<EdAIBackend>();

  private readonly platform: ModelsPlatform;
  readonly catalog: EdAIBackendRegistry;
  private readonly nil: unknown;
  constructor(platform: ModelsPlatform, catalog: EdAIBackendRegistry, nil: unknown) {
    this.platform = platform; this.catalog = catalog; this.nil = nil;
    this.backends = catalog.entries as ReadonlyMap<string, Backend>;
  }
  private error(kind: string, message: string, irritants?: unknown[]): never { throw this.platform.error(kind, message, irritants); }
  private checkUrl(url: string, who: string): ModelURL { return checkModelUrl(url, who, u => this.platform.parseUrl(u), (k, m) => this.platform.error(k, m)); }
  originOf(url: string): string | null { try { return this.platform.parseUrl(url)?.origin ?? null; } catch { return null; } }
  isLoopback(url: string): boolean { try { return isLoopbackHost(this.platform.parseUrl(url)?.hostname ?? ''); } catch { return false; } }
  private readSecret(c: Credential): string | null { return readCredentialSecret(c.name, name => this.platform.readCredential(name)); }
  readonly host: EdAIBackendHost = {
    credential: value => {
      if (value === false || value instanceof Credential) return value;
      return this.error('wrong-type-argument', 'expected a (credential NAME) handle or #f');
    },
    bind: b => {
      const url = this.checkUrl(b.endpoint, 'ai-make-backend');
      if (b.adapter === 'llama-infill' && !isLoopbackHost(url.hostname))
        return this.error('user-error', 'ai-make-backend: llama-infill needs a loopback URL without user information');
      const cred = b.credential;
      if (cred !== false && !(cred instanceof Credential)) return this.error('wrong-type-argument', 'expected a (credential NAME) handle or #f');
      if (cred && cred.origin !== url.origin)
        return this.error('credential-origin', `${cred.__print()} is bound to ${cred.origin}, not ${url.origin}`, [cred]);
      this.registered.add(b);
    },
    usable: b => this.usable(b as Backend),
  };
  private piEntries(): Record<string, unknown> {
    try { return JSON.parse(this.platform.piMetadata() || '{}') ?? {}; } catch { return {}; }
  }
  private piEnv(id: string) {
    const env = (this.piEntries()[id] as { env?: Record<string, string> } | undefined)?.env;
    return (name: string) => env?.[name] || this.platform.env(name);
  }
  /** Registers a backend for each account. Returns the one that LOGIN, a label of piLogins, signs in to. */
  discoverPi(login?: string): string | false {
    const stored = this.piEntries(), catalog = this.platform.piCatalog, select = piLogins(catalog).find(l => l.label === login)?.id;
    let selected: string | false = false;
    for (const id of Object.keys(catalog)) {
      const entry = stored[id];
      if (!piAccount(id, entry, catalog) && !this.ambient.includes(id)) continue;
      const available = (entry as { availableModelIds?: string[] } | undefined)?.availableModelIds;
      for (const [index, group] of catalog[id].groups.entries()) {
        const name = catalog[id].name + (index ? ' ' + (index + 1) : '');
        const endpoint = piOrigin(id, group.endpoint, this.piEnv(id));
        const names = Array.isArray(available) ? group.models.filter(m => available.includes(m)) : group.models;
        if (!endpoint || !names.length) continue;
        const b = this.backends.get(name);
        if (b && this.profiles.get(b) !== id) continue;
        if (!b || b.endpoint !== endpoint || b.models.join('\n') !== names.join('\n')) {
          const made = this.catalog.create(name, id === 'anthropic' ? 'anthropic' : 'openai-chat', endpoint, names[0], false, this.nil, names, { default: names[0] });
          this.profiles.set(made, id);
          this.catalog.register(made);
        }
        if (!selected && id === select) selected = name;
      }
    }
    return selected;
  }
  /** The backend to use when he chose none: that of a stored account, one from the environment, one of his own; of several
      in the order of piRank. Never Pi's Anthropic by itself. */
  preferred(): string | false {
    const stored = this.piEntries(), rank = (b: ChatBackend) => {
      const id = this.profiles.get(b);
      return !id ? 6 : piRank(id) + (stored[id] ? 0 : 3);
    };
    const usable = [...this.chatBackends()].filter(b => this.profiles.get(b) !== 'anthropic' && this.usable(b));
    return usable.sort((a, b) => rank(a) - rank(b))[0]?.name ?? false;
  }
  configure(config: ModelsConfig) {
    this.discoverPi();
    const tiers = config.tiers && typeof config.tiers === 'object' && Object.keys(config.tiers).length ? { ...config.tiers } : undefined;
    if (config.anthropic?.baseUrl || config.anthropic?.credential)
      this.bindBackend('anthropic', 'anthropic', config.anthropic, tiers ?? DEFAULT_TIERS);
    if (config.openai?.baseUrl) this.bindBackend('openai', 'openai-chat', config.openai, tiers ?? { default: this.platform.piCatalog.openai.groups[0].models[0] });
    for (const [name, entry] of Object.entries(config.credentials && typeof config.credentials === 'object' ? config.credentials : {})) {
      if (!CREDENTIAL_NAME.test(name) || !entry) this.error('user-error', 'Invalid configured model credential');
      const u = this.checkUrl(entry.origin, 'models.credentials');
      if (!/^https?:\/\/[^/?#%]+\/?$/i.test(entry.origin) || u.pathname !== '/' || u.search || u.hash)
        this.error('user-error', 'Model credential configuration requires an exact origin, not a URL path');
      this.bindCredentialOrigin(name, u.origin);
    }
  }
  private bindCredentialOrigin(name: string, origin: string) {
    if (this.credentials.has(name) && this.credentials.get(name) !== origin)
      this.error('credential-origin', 'A model credential cannot be bound to multiple origins');
    this.credentials.set(name, origin);
  }
  bindBackend(name: string, adapter: EdAIHttpAdapter, config: ModelBackendConfig, tiers: Tiers) {
    const endpoint = this.catalog.endpointFor(adapter, config.baseUrl);
    let credential: Credential | false = false;
    if (config.credential) {
      const key = String(config.credential);
      if (!CREDENTIAL_NAME.test(key)) this.platform.warn?.(name, 'bad name');
      else {
        const origin = this.checkUrl(endpoint, 'models').origin;
        this.bindCredentialOrigin(key, origin);
        credential = new Credential(key, origin);
      }
    }
    const models = [...new Set(Object.values(tiers).map(String))];
    this.catalog.register(this.catalog.create(name, adapter, endpoint, tiers.default ?? models[0] ?? false, credential, this.nil, models, tiers));
  }
  credential(name: string): Credential {
    const origin = this.credentials.get(name);
    if (!origin) return this.error('user-error', `credential: no credential named ${JSON.stringify(name)} is configured (edit.json models.credentials)`);
    return new Credential(name, origin);
  }
  piProfile(b: Backend | null) { return b && this.profiles.get(b); }
  credentialAvailable(c: Credential): boolean { return this.readSecret(c) !== null; }
  usable(b: Backend | null | undefined): boolean {
    if (!b) return false;
    const id = this.profiles.get(b);
    if (id) return piAccount(id, this.piEntries()[id], this.platform.piCatalog) || this.ambient.includes(id);
    return b.credential ? this.credentialAvailable(b.credential) : this.isLoopback(b.endpoint);
  }
  private requireUsable(b: Backend): void {
    if (this.usable(b)) return;
    if (this.profiles.has(b)) return this.error('user-error', `${b.name} has no account any more. Sign in with M-x ai-login`);
    if (b.credential) return this.error('user-error', `${b.name} has no key: there is no readable file ${b.credential.name} in the credentials directory`);
    this.error('user-error', `${b.name} has no key, and ${this.originOf(b.endpoint)} is not on this machine`);
  }
  backendNamed(value: unknown, who = 'ai-chat', print: (value: unknown) => string = String): ChatBackend {
    const b = this.catalog.is(value) ? value : typeof value === 'string' ? this.backends.get(value) : undefined;
    if (b && isChatBackend(b)) return b;
    if (b) return this.error('user-error', `${who}: adapter ${b.adapter} is not a chat backend`);
    return this.error('user-error', `${who}: no backend named ${typeof value === 'string' ? JSON.stringify(value) : print(value)} (ai-backends lists them)`);
  }
  infillBackend(value: unknown): InfillBackend {
    const b = this.catalog.is(value) ? value : typeof value === 'string' ? this.backends.get(value) : undefined;
    if (b?.adapter !== 'llama-infill' || this.backends.get(b.name) !== b)
      return this.error('user-error', 'ai-complete: expected a registered llama-infill backend');
    return b as InfillBackend;
  }
  *chatBackends(): IterableIterator<ChatBackend> { for (const b of this.backends.values()) if (isChatBackend(b)) yield b; }
  resolve(b: Backend, requestedTier: unknown, model: unknown): { model: string | null; tier: string } {
    const tier = typeof requestedTier === 'string' && b.tiers[requestedTier] ? requestedTier : 'default';
    return { tier, model: typeof model === 'string' && model && b.models.includes(model) ? model : b.tiers[tier] || b.model || null };
  }

  private headersFor(b: Backend, u: ModelURL, who: string): Record<string, string> {
    const headers: Record<string, string> = Object.create(null);
    headers['content-type'] = 'application/json';
    headers.accept = 'text/event-stream';
    if (b.adapter === 'anthropic') headers['anthropic-version'] = '2023-06-01';
    const cred = b.credential;
    if (cred) {
      if (u.origin !== cred.origin)
        this.error('credential-origin', `${who}: ${cred.__print()} is bound to ${cred.origin}, not ${u.origin}`, [cred]);
      const secret = this.readSecret(cred);
      if (secret === null) this.error('user-error', `${who}: ${cred.__print()} is not available: no readable file ${cred.name} in the credentials directory (LoadCredential)`, [cred]);
      if (badHeaderValue.test(secret)) this.error('http-error', 'Model credential cannot be used as a request header');
      if (b.adapter === 'anthropic') headers['x-api-key'] = secret;
      else headers.authorization = `Bearer ${secret}`;
    }
    return headers;
  }
  private async open(b: Backend, u: ModelURL, body: string, who: string, options: ModelRoundOptions, maxBytes: number, chat?: ModelRequest): Promise<ModelHttpResponse> {
    const { signal, deadline } = options;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      options.checkSend(); // At the actual send, after the host grants a gate slot, and again on every retry.
      if (Date.now() >= deadline) this.error('timeout', 'AI request passed its deadline');
      if (this.registered.has(b) && this.backends.get(b.name) !== b)
        this.error('user-error', 'AI backend changed before sending');
      const headers = this.headersFor(b, u, who);
      let response: ModelHttpResponse;
      try { response = await this.platform.open({ url: u.href, method: 'POST', headers, body, deadline, maxBytes, fixedLoopback: isLoopbackHost(u.hostname), signal }); }
      catch { signal.throwIfAborted(); return this.error('http-error', `${chat ? b.name : who}: no connection to ${u.host}. Check the network, or whether the server runs`); }
      if (!signal.aborted && response.status >= 200 && response.status < 300) return response;
      let text = '';
      if (chat && (response.status === 400 || response.status === 422)) {
        try { for (let part; text.length < 8192 && (part = await response.next()) !== null;) text += part; } catch { /* What came is enough. */ }
      }
      response.cancel();
      signal.throwIfAborted();
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.location?.trim();
        if (b.adapter !== 'llama-infill' && b.credential && location && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(location)) {
          const next = this.originOf(location.startsWith('//') ? u.protocol + location : location);
          if (next && next !== u.origin)
            this.error('credential-origin', 'Credential-bearing model request redirected to another origin and was not followed', [b.credential]);
        }
        this.error('http-error', `${chat ? b.name : who}: ${u.host} redirects to another address, which is not followed. Check the :url of the backend`);
      }
      const setting = chat && refusedSetting(response.status, text, chat);
      if (setting) throw new Refused(setting);
      if (!chat || !RETRY_STATUS.has(response.status) || attempt + 1 >= RETRY_ATTEMPTS)
        this.error('http-error', chat ? modelProblem(b.name + ' / ' + chat.model, response.status, text) : `${who}: upstream HTTP ${response.status}`, [response.status]);
      const wait = Math.min(retryAfterMs(response.headers['retry-after']) ?? 1000 * 2 ** attempt, Math.max(0, deadline - Date.now()));
      this.platform.retry?.(b.name, response.status, attempt + 1, wait);
      await this.platform.sleep(wait, signal);
    }
  }
  private async *events(response: ModelHttpResponse, signal: ModelSignal, who: string): AsyncGenerator<string> {
    signal.throwIfAborted();
    if (response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream')
      this.error('http-error', `${who}: expected an event stream`);
    const parser = new SseParser();
    for (;;) {
      signal.throwIfAborted();
      let chunk: string | null;
      try { chunk = await response.next(); }
      catch { signal.throwIfAborted(); return this.error('http-error', `${who}: response stream failed`); }
      signal.throwIfAborted();
      if (chunk === null) return;
      if (!chunk) continue;
      for (const event of parser.push(chunk)) {
        signal.throwIfAborted();
        yield event;
      }
    }
  }

  /** One answer. A setting that the model refuses is left out, now and in later rounds, instead of failing them. */
  async *singleRound(b: ChatBackend, req: ModelRequest, options: ModelRoundOptions): RoundStream {
    const key = (setting: Setting) => JSON.stringify([b.endpoint, req.model, setting, req[setting]]), ignored: Setting[] = [];
    for (;;) {
      try {
        const refused = SETTINGS.filter(setting => this.refused.has(key(setting)));
        const result = yield* this.round(b, { ...req, ...Object.fromEntries(refused.map(setting => [setting, undefined])) }, options);
        return ignored.length ? { ...result, ignored } : result;
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        this.refused.add(key(e.setting));
        ignored.push(e.setting);
      }
    }
  }
  private replayKey(b: ChatBackend, req: ModelRequest, blocks: ToolHistoryBlock[]) { return JSON.stringify([b.name, req.model, blocks]); }
  private async *round(b: ChatBackend, req: ModelRequest, options: ModelRoundOptions): RoundStream {
    const who = 'ai-request', u = this.checkUrl(b.endpoint, who);
    this.requireUsable(b);
    const profile = this.profiles.get(b);
    const messages = req.messages.map(({ role, content, images, toolHistory: h }) => ({
      role, content, images, toolHistory: h && { ...h, replay: this.replays.get(this.replayKey(b, req, h.blocks)) },
    }));
    const pi = this.platform.piRound({ name: b.name, profile, file: profile && this.platform.piFile, endpoint: b.endpoint,
      adapter: b.adapter, req: { ...req, messages } }, options.signal);
    let received = false;
    let response: ModelHttpResponse | undefined, chunk: string | null = null, bytes = 0;
    try {
      for (;;) {
        options.signal.throwIfAborted();
        const step = await pi.next(chunk);
        chunk = null;
        if (step.done) {
          if ('error' in step.value) {
            if (step.value.refused && !received) throw new Refused(step.value.refused);
            return this.error('http-error', step.value.error);
          }
          const { replay, ...result } = step.value.result;
          if (!received) this.error('http-error', 'Unexpected provider result');
          if (profile && replay && result.toolBlocks) {
            this.replays.set(this.replayKey(b, req, result.toolBlocks), replay);
            if (this.replays.size > MAX_REPLAYS) this.replays.delete(this.replays.keys().next().value!);
          }
          return result;
        }
        const event = step.value;
        if ('ready' in event) {
          options.checkSend();
          if (!profile || this.backends.get(b.name) !== b || !this.usable(b))
            this.error('user-error', `${b.name}: the account changed before sending. Send again`);
        } else if ('received' in event) {
          received = true;
          yield ROUND_RECEIVE;
        } else if ('body' in event) {
          if (response || this.platform.byteLength(event.body) > MAX_PROMPT_BYTES) this.error('user-error', 'Invalid or oversized AI request');
          response = await this.open(b, u, event.body, who, options, CHAT_WIRE_BYTES, req);
          received = true;
          yield ROUND_RECEIVE;
          if (response.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream')
            this.error('http-error', `${b.name}: ${u.host} did not answer as a model. Check the :url of the backend`);
        } else if ('read' in event) {
          if (!response) this.error('http-error', 'Invalid Pi stream');
          try { chunk = await response.next(); }
          catch { options.signal.throwIfAborted(); this.error('http-error', modelProblem(b.name + ' / ' + req.model, 0)); }
        } else {
          if ((bytes += this.platform.byteLength(event.text)) > MAX_PROMPT_BYTES) this.error('http-error', 'AI response too large');
          yield new RoundDelta(event.text);
        }
      }
    } finally { response?.cancel(); await pi.return({ error: 'cancelled' }); }
  }
  async *infill(b: InfillBackend, req: InfillRequest, options: ModelRoundOptions): RoundStream {
    const who = 'ai-complete', u = this.checkUrl(b.endpoint, who);
    if (!isLoopbackHost(u.hostname)) this.error('http-error', `${who}: expected a loopback URL without user information`);
    this.infillBackend(b);
    const size = (s: string) => this.platform.byteLength(s);
    const promptTooLarge = () => this.error('user-error', `${who}: exceeded prompt byte budget`);
    let remaining = MAX_PROMPT_BYTES - size(req.prefix) - size(req.suffix);
    if (remaining < 0) promptTooLarge();
    for (const { content } of req.context) if ((remaining -= size(content)) < 0) promptTooLarge();
    const body = JSON.stringify({ input_prefix: req.prefix, input_suffix: req.suffix,
      input_extra: req.context.map(({ content }, i) => ({ filename: `context-${i + 1}`, text: content })),
      model: req.model ?? undefined, stream: true, n_predict: Math.min(req.maxTokens ?? INFILL_TOKENS, INFILL_TOKENS), temperature: req.temperature });
    if (size(body) > MAX_PROMPT_BYTES) promptTooLarge();
    const resp = await this.open(b, u, body, who, options, INFILL_WIRE_BYTES);
    try {
      yield ROUND_RECEIVE;
      const fail = (reason: string) => this.error('http-error', `${who}: ${reason}`);
      let stopped = false, length = false, bytes = 0;
      for await (const data of this.events(resp, options.signal, who)) {
        if (stopped && data === '[DONE]') continue;
        const event = parseJSON<{ content?: unknown; stop?: unknown; stop_type?: unknown; error?: unknown }>(data);
        if (stopped || !event || event.error !== undefined || (event.content !== undefined && typeof event.content !== 'string')
            || (event.stop !== undefined && typeof event.stop !== 'boolean') || (event.content === undefined && event.stop !== true))
          return fail('invalid completion stream event');
        if (event.stop === true) { stopped = true; length = event.stop_type === 'limit'; }
        const text = typeof event.content === 'string' ? safeInsertion(event.content) : '';
        if (!text) continue;
        if ((bytes += size(text)) > INFILL_OUTPUT_BYTES) fail('completion exceeded its output size limit');
        yield new RoundDelta(text);
      }
      if (!stopped) fail('completion stream ended without a provider stop');
      return { reason: length ? 'length' : 'done', calls: [], usage: null };
    } finally { resp.cancel(); }
  }
}
