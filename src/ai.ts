/* gptel for Edwin: chat with a language model from a Markdown buffer, one-shot answers and rewrites in
   any buffer, through a provider-agnostic backend layer. The first backend is the artifact's Claude
   'sample' capability; OpenAI-compatible servers (OpenRouter, xAI, Groq, Mistral, Ollama, llama.cpp),
   the Anthropic Messages API and a Claude connector reached through the artifact's 'mcp' capability
   are the others. Every backend takes one neutral request shape and runs the whole tool loop inside,
   so the chat code never sees provider details. The Scheme API is documented at the top of ai.scm. */
(function () {
'use strict';
/* the neutral request every backend takes, and what it answers */
type AIMessage = { role: 'system' | 'user' | 'assistant'; content: string };
type AIToolCtx = { signal?: AbortSignal; buffer?: EdBuffer };
/* a page tool: INPUT is the model's JSON object */
type AITool = { name: string; description: string; inputSchema: object; execute: (input: Record<string, unknown>, ctx?: AIToolCtx) => unknown };
type AIRequest = {
  messages: AIMessage[]; tools: AITool[]; modelTier: string; backend: string | null; presetBackend: string | null; presetModel: string | null; maxRounds: number;
  temperature?: number; maxTokens?: number; effort?: string; model?: string;
};
/* the request a backend streams: send has chosen the model */
type AIStreamRequest = AIRequest & { model: string };
type AIStreamOpts = { onText: (text: string) => void; onToolDispatch: () => void; signal?: AbortSignal; buffer?: EdBuffer };
type AIResult = { text: string; complete: boolean; truncated?: boolean; tier?: string; usage?: unknown; rounds?: number };
type AISendResult = AIResult & { backend: AIBackend; model: string; tried: string[] };
/* true, or why the backend cannot answer here */
type AIAvail = true | string;
type AIBackend = EdAIBackend;
type AIPageAdapter = {
  readonly storedKey?: boolean;
  _avail?: AIAvail | Promise<AIAvail>;
  available(): AIAvail | Promise<AIAvail>;
  stream(req: AIStreamRequest, o: AIStreamOpts): Promise<AIResult>;
};
type AIHttpOptions = { storedKey: boolean; streamOn: boolean; headers: Record<string, string> };
type AIMcpTarget = { server: string; tool: string };
type AIPreset = {
  name: string; description: string; system: string; backend: string | null; model: string | null; modelTier: string;
  temperature: number | undefined; maxTokens: number | undefined; tools: string[]; memory: boolean;
};
type AIPresetPlist = { description?: string; system?: string; backend?: string; model?: string; modelTier?: string; temperature?: unknown; maxTokens?: unknown; tools?: unknown; memory?: SchemeValue };
type AIErrorOpts = { exhausted?: boolean; transient?: boolean; text?: string; status?: number };
/* an error object in a provider's answer */
type AIErrorBody = { message?: string; type?: string; code?: string };
/* the artifact's sample and mcp capabilities, as this file calls them */
type AISampleOpts = {
  signal?: AbortSignal; cache: boolean; onText: (u: { text: string }) => void; modelTier?: string; model?: string; effort?: string;
  tools?: { name: string; description: string; inputSchema: object; execute: (input: Record<string, unknown>, ctx?: AIToolCtx) => unknown }[];
};
type AISample = (turns: { role: string; content: string }[], opts: AISampleOpts) => Promise<{ text: string; truncated?: boolean; modelTierApplied?: string }>;
type AIMcpResult = { payload?: unknown; content?: unknown; isError?: boolean };
type AIMcp = { callTool(server: string, tool: string, args: unknown, opts: { signal?: AbortSignal }): Promise<AIMcpResult> };
/* OpenAI chat completions: a streamed chunk or the whole answer */
type AIOpenAIToolCall = { index?: number; id?: string; function?: { name?: string; arguments?: string } };
type AIOpenAIMsg = { content?: string | null; tool_calls?: AIOpenAIToolCall[] };
type AIOpenAIAnswer = { error?: AIErrorBody; usage?: unknown; choices?: { finish_reason?: string | null; delta?: AIOpenAIMsg; message?: AIOpenAIMsg }[] };
type AIOpenAIWireMsg = { role: string; content: string | null; tool_calls?: unknown[]; tool_call_id?: string };
/* the Messages API: a stream event or the whole answer */
type AIAnthropicEvent = {
  type: string; index: number; content_block: { type: string; id?: string; name?: string; text?: string };
  delta: { type?: string; text: string; partial_json: string; stop_reason?: string }; usage?: unknown; error?: AIErrorBody;
};
type AIAnthropicAnswer = { type: string; error?: AIErrorBody; stop_reason: string | null; usage?: unknown; content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[] };
type AIAnthropicBlock = { type: string; id?: string; name?: string; text?: string; json?: string };
type AIRegion = { readonly s: number; readonly e: number; set(text: string): void; reset(pos: number): void; release(): void };
type AIRewriteTarget = { b: EdBuffer; ver: number; s: number; e: number };
type AIChatTurn = { role: 'user' | 'assistant'; lines: string[] };
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, EC = globalThis.EvilCore;
// Native Edwin also uses the generator evaluator for live Scheme, but owns its page-style adapters.
const daemonImage = Ed.host.kind === 'node' && globalThis.SCHEME_MODE === 'gen';
const { intern, signal, truthy, listOf, arr, NIL, Sym } = L;
const { D, CMD } = L;
const cur = () => E.current;
const { bol, eol } = Ed;
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const OLD_KEY_FILE_PFX = 'gptel/keys/';
const SECRET_PFX = 'lmacs:secret:gptel-origin/'; // not Ed.Store, and never read old name-only keys
const SANDBOX = 'blocked by the artifact sandbox: run Edwin from your own host, or use an mcp backend';
function modelTransportUnavailable() {
  if (Ed.hooks.localAi) return 'This command configures browser backends. Configure native model credentials in edit.json and CREDENTIALS_DIRECTORY (see docs/ai-backends.md).';
  return 'This view has no browser model transport. Use native Edwin or an attached desktop with a configured model backend.';
}

function requirePageAi() {
  if (typeof AbortController !== 'function' || (typeof fetch !== 'function' && !hasClaude()))
    return signal('user-error', modelTransportUnavailable());
}

L.defvar('gptel-backend', 'Claude', 'Name of the backend gptel-send uses (see gptel-backends).');
L.defvar('gptel-model', false, 'Model for gptel-backend, or #f for the preset’s choice. A tier name (quick, default, complex) is accepted for Claude.');
L.defvar('gptel-fallback-backends', NIL, 'Backend names tried in order when the current one is exhausted (rate limited, out of usage) or unavailable (down, overloaded, not usable in this view).');
L.defvar('gptel-preset', 'default', 'Name of the active preset (see gptel-presets).');
L.defvar('gptel-effort', false, 'Thinking effort for Claude backends: "low", "medium", "high" or #f.');
L.defvar('gptel-system-prompt', 'Short, direct answers. Skip extra context unless it changes correctness.', 'The default system prompt.');
L.defvar('gptel-chat-directory', 'roam/chats/', 'Prefix of the files gptel chats are saved in.');
L.defvar('gptel-memory-file', 'roam/chats/memory.md', 'Long-term notes sent as context with every assistant request.');
L.defvar('gptel-max-rounds', 8, 'Most tool rounds one request may make.');
L.defvar('ai-allow-model-scheme', false, 'Enable model-proposed Scheme only with a full per-invocation review. Exactly #t opts in.');

/* ---------- backend data and registry, shared with edwind ---------- */
const httpDefaults = Object.freeze({
  'openai-chat': Object.freeze({ base: 'https://api.openai.com', path: '/v1/chat/completions' }),
  anthropic: Object.freeze({ base: 'https://api.anthropic.com', path: '/v1/messages' }),
});
function httpEndpoint(endpoint: string, allowQuery = false): Pick<URL, 'protocol' | 'host' | 'hostname' | 'origin'> {
  // URL normalizes inputs such as `https:host`, backslashes and embedded newlines. Validate the input
  // as well as the parsed userinfo so no displayed spelling can conceal where a key would be sent.
  const fail = () => signal('user-error', 'AI endpoint must be an absolute HTTP(S) URL without credentials, whitespace or fragment');
  const match = /^(https?):\/\/(\[[a-f\d:]+\]|[a-z\d.-]+)(?::(\d+))?(?=\/|\?|$)/i.exec(endpoint);
  const query = endpoint.indexOf('?');
  if (!match || match[2].endsWith('.') || /[\\#\s\p{Cc}\p{Cf}\p{Cs}]/u.test(endpoint) || query !== -1 && !allowQuery) return fail();
  const pathname = endpoint.slice(match[0].length, query === -1 ? undefined : query) || '/';
  if (!/^(?:[a-z\d._~!$&'()*+,;=:@/-]|%[a-f\d]{2})+$/i.test(pathname) ||
      pathname.split('/').some(part => /^(\.|%2e){1,2}$/i.test(part))) return fail();
  const hostname = match[2].toLowerCase();
  const secretQueryKey = (name: string) => /^(?:key|apikey|xapikey|token|accesstoken|refreshtoken|bearertoken|secret|clientsecret|credentials?|auth|authorization|password|passwd|sig|signature|xamz.+|xgoog.+)$/.test(name.toLowerCase().replace(/[^a-z]/g, ''));
  if (typeof URL === 'function') {
    let url: URL;
    try { url = new URL(endpoint); } catch { return fail(); }
    if (url.username || url.password || url.hostname !== hostname || url.pathname !== pathname) return fail();
    for (const name of url.searchParams.keys()) if (secretQueryKey(name)) return fail();
    return url;
  }
  // The native V8 host has no Web URL or fetch API. Validate the canonical ASCII endpoint
  // syntax for registration and compute its origin without depending on browser globals.
  if (query !== -1) {
    try {
      for (const part of endpoint.slice(query + 1).split('&'))
        if (secretQueryKey(decodeURIComponent(part.split('=', 1)[0]))) return fail();
    } catch { return fail(); }
  }
  if (hostname.startsWith('[')) {
    const halves = hostname.slice(1, -1).split('::');
    const groups = halves.flatMap(part => part ? part.split(':') : []);
    if (halves.length > 2 || (halves.length === 1 ? groups.length !== 8 : groups.length >= 8)
        || groups.some(group => !/^[a-f\d]{1,4}$/.test(group))) return fail();
  } else {
    const labels = hostname.split('.');
    if (labels.some(label => !/^[a-z\d](?:[a-z\d-]*[a-z\d])?$/.test(label))) return fail();
    if (/^(?:\d+|0x[a-f\d]*)$/.test(labels[labels.length - 1]) &&
        (labels.length !== 4 || labels.some(label => !/^(0|[1-9]\d{0,2})$/.test(label) || Number(label) > 255))) return fail();
  }
  const protocol = match[1].toLowerCase() + ':', port = match[3] === undefined ? null : Number(match[3]);
  if (port !== null && port > 65535) return fail();
  const host = port === null || port === (protocol === 'https:' ? 443 : 80) ? hostname : `${hostname}:${port}`;
  return { protocol, host, hostname, origin: `${protocol}//${host}` };
}
function endpointFor(adapter: EdAIHttpAdapter, base: string = httpDefaults[adapter].base, path: string = httpDefaults[adapter].path) {
  httpEndpoint(base);
  if (!path || path.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(path))
    return signal('user-error', 'AI endpoint path must not name a different authority');
  return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}
class Backend<A extends string, C> implements EdAIBackend<A, C> {
  declare readonly name: string;
  declare readonly adapter: A;
  declare readonly endpoint: string;
  declare readonly model: string | false;
  declare readonly credential: C;
  declare readonly fileRules: unknown;
  declare readonly models: readonly string[];
  declare readonly tiers: Readonly<Record<string, string>>;
  constructor(name: string, adapter: A, endpoint: string, model: string | false, credential: C,
      fileRules: unknown, models?: readonly string[], tiers: Record<string, string> = {}) {
    if (!name || !adapter || !endpoint) signal('user-error', 'ai-backend needs a name, adapter and endpoint');
    if (adapter === 'openai-chat' || adapter === 'anthropic' || adapter === 'llama-infill')
      httpEndpoint(endpoint, daemonImage || Ed.host.kind === 'native');
    this.name = name; this.adapter = adapter; this.endpoint = endpoint;
    this.model = model; this.credential = credential; this.fileRules = fileRules;
    this.models = Object.freeze(models ? [...models] : model === false ? [] : [model]);
    this.tiers = Object.freeze(Object.assign(Object.create(null), tiers));
    Object.freeze(this);
  }
  __print() { return `#<gptel-backend ${this.name}>`; }
  toString() { return this.__print(); }
  toJSON() { return this.__print(); }
}
const backends = new Map<string, AIBackend>();
let backendHost: EdAIBackendHost;
function register<B extends AIBackend>(backend: B, options: EdAIBackendOptions = {}): B {
  backendHost.bind(backend, options);
  backends.set(backend.name, backend);
  return backend;
}
globalThis.EdAIBackends = {
  entries: backends, httpDefaults, endpointFor, register,
  create: (...args) => new Backend(...args),
  is: (value): value is AIBackend => value instanceof Backend,
  useHost: host => { backends.clear(); backendHost = host; },
};
function backendRef(value: SchemeValue, who: string): AIBackend {
  if (value instanceof Backend) return value;
  const name = strOf(value);
  const b = name === null ? undefined : backends.get(name);
  if (!b) return signal('user-error', `${who}: no such backend (gptel-backends lists them)`);
  return b;
}
function rulesOf(v: SchemeValue) {
  if (!L.isList(v)) return signal('wrong-type-argument', 'ai-backend: file-rules must be a proper list');
  return v;
}
D('ai-backend', 'name adapter endpoint model credential file-rules', 'Construct backend data without registering or contacting it.', ([name, adapter, endpoint, model, credential, rules]: SchemeValue[]) =>
  new Backend(str(name), strOf(adapter) ?? str(adapter), str(endpoint), str(model), backendHost.credential(credential, false), rulesOf(rules)));
D('ai-register-backend!', 'backend', 'Register BACKEND on this editor owner. A name replaces its previous registration.', ([b]: SchemeValue[]) => {
  if (!(b instanceof Backend)) return signal('wrong-type-argument', 'ai-register-backend!: expected a backend');
  return register(b);
});
D('ai-backend-ref', 'name', 'Look up a registered backend by NAME.', ([name]: SchemeValue[]) => backendRef(name, 'ai-backend-ref'));
D('ai-backend-info', 'backend', 'Backend data as an alist, with no transport options or secret bytes.', ([x]: SchemeValue[]) => {
  const b = backendRef(x, 'ai-backend-info');
  return listOf([
    L.cons(intern('name'), b.name), L.cons(intern('adapter'), intern(b.adapter)), L.cons(intern('endpoint'), b.endpoint),
    L.cons(intern('model'), b.model), L.cons(intern('credential'), b.credential as SchemeValue), L.cons(intern('file-rules'), b.fileRules as SchemeValue),
    L.cons(intern('models'), listOf([...b.models])), L.cons(intern('tiers'), listOf(Object.entries(b.tiers).map(([k, v]) => L.cons(intern(k), v)))),
  ]);
});
D('gptel-backends', '', 'Names of the defined backends.', () => listOf([...backends.keys()]));
D('gptel-backend?', 'x', '#t if X is a backend value.', ([x]: SchemeValue[]) => x instanceof Backend);
/* ---------- errors: one shape for every provider ---------- */
class AIError extends Error {
  declare code: string;
  declare exhausted: boolean;
  declare transient: boolean;
  declare text: string;
  declare status: number | undefined;
  constructor(code: string, message: string, opts?: AIErrorOpts) { super(message); this.code = code; this.exhausted = !!(opts && opts.exhausted); this.transient = !!(opts && opts.transient); this.text = opts && opts.text || ''; this.status = opts && opts.status; }
}
const cancelled = (text?: string) => new AIError('cancelled', 'Aborted', { text });
const isAbort = (e: { name?: unknown; code?: unknown } | null | undefined) => e && (e.name === 'AbortError' || e.code === 'cancelled');
const QUOTA_RE = /quota|credit|billing|balance|limit|exhaust|usage|insufficient/i;
/* Classify an HTTP failure: 429, and 402/403 with a quota message, are exhaustion; 5xx (529 overloaded
   included) and 408 mean the backend is down for now. Both are worth a fallback. */
function httpError(status: number, bodyText: string, url: string) {
  let msg = bodyText;
  try { const j = JSON.parse(bodyText) as { error?: AIErrorBody; message?: string; detail?: string }; msg = (j.error && (j.error.message || j.error.type)) || j.message || j.detail || bodyText; } catch (e) { /* plain text */ }
  msg = String(msg || '').replace(/\s+/g, ' ').slice(0, 300);
  const exhausted = status === 429 || ((status === 402 || status === 403) && QUOTA_RE.test(msg));
  const hint = status === 401 ? ' (set a key with M-x gptel-set-api-key)' : '';
  return new AIError(exhausted ? 'rate_limited' : 'http', `HTTP ${status} from ${hostOf(url)}${hint}`, { exhausted, status, transient: status >= 500 || status === 408 });
}
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return '?'; } };
/* An error event inside a stream: overloaded or server-side errors are transient. */
const streamError = (name: string, err: AIErrorBody | null | undefined) => new AIError('http', `${name}: upstream stream error`, { transient: /overload|server|api_error|unavailable|timeout/i.test(String(err && (err.type || err.code) || '')) });

/* ---------- the artifact runtime: window.claude and its capabilities ---------- */
const hasClaude = () => typeof claude !== 'undefined' && claude && typeof claude.use === 'function';
const caps = new Map<string, Promise<unknown>>();
function useCap(name: string) {
  if (!hasClaude()) return Promise.resolve(null);
  if (!caps.has(name)) caps.set(name, Promise.resolve().then(() => claude.use(name)).catch(() => null));
  return caps.get(name)!;
}
/* Hosts the page's CSP refused: the definitive sign of the sandbox. */
const cspBlocked = new Set<string>();
Ed.host.onCspViolation((e: { blockedURI?: string }) => { if (e.blockedURI) cspBlocked.add(hostOf(e.blockedURI)); });

/* ---------- API keys: never in init.scm, never files ---------- */
/* Keys live under their own storage prefix, not in Ed.Store: the Store is the file namespace that
   grep, find-file, recent files and project search list, and the model's grep tool reads it. */
const secretMem = new Map<string, string>();
const keySlot = (b: AIBackend) => SECRET_PFX + encodeURIComponent(JSON.stringify([b.name, httpEndpoint(b.endpoint).origin]));
function getKey(b: AIBackend) {
  const slot = keySlot(b);
  try { const v = Ed.host.storage.get(slot); if (v !== null) return v; } catch { /* no storage */ }
  return secretMem.get(slot) ?? null;
}
function setKey(b: AIBackend, key: string) {
  const slot = keySlot(b);
  if (key) { secretMem.set(slot, key); try { Ed.host.storage.set(slot, key); } catch { /* memory only */ } }
  else { secretMem.delete(slot); try { Ed.host.storage.remove(slot); } catch { /* memory only */ } }
}

/* ---------- helpers shared by the HTTP backends ---------- */
const joinRounds = (a: string, b: string) => a && b ? a + '\n\n' + b : a || b;
function httpUnavailable(streamOn: boolean) {
  return typeof fetch !== 'function' || typeof AbortController !== 'function' || (streamOn && typeof TextDecoder !== 'function')
    ? modelTransportUnavailable() : null;
}
async function doFetch(b: AIPageAdapter, url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined) {
  let resp: Response;
  try { resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal, mode: 'cors', redirect: 'error', credentials: 'omit' }); }
  catch (e) {
    if (isAbort(e)) throw cancelled();
    if (hasClaude() || cspBlocked.has(hostOf(url))) { b._avail = SANDBOX; throw new AIError('blocked', SANDBOX); }
    throw new AIError('network', `cannot reach ${hostOf(url)} or its response redirected`, { transient: true });
  }
  if (resp.status >= 300 && resp.status < 400 || resp.redirected) throw new AIError('http', 'Model request refused a redirect');
  if (!resp.ok) { let t = ''; try { t = await resp.text(); } catch (e) { /* empty */ } throw httpError(resp.status, t, url); }
  return resp;
}
/* Read a text/event-stream body, calling onData with each non-empty data: payload (except [DONE]). */
async function readSSE(resp: Response, onData: (d: string) => void) {
  const reader = resp.body!.getReader(), dec = new TextDecoder();
  let buf = '';
  const line = (l: string) => { l = l.replace(/\r$/, ''); if (l.startsWith('data:')) { const d = l.slice(5).trim(); if (d && d !== '[DONE]') onData(d); } };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let k: number;
      while ((k = buf.indexOf('\n')) >= 0) { line(buf.slice(0, k)); buf = buf.slice(k + 1); }
    }
    if (buf) line(buf);
  } catch (e) { if (isAbort(e)) throw cancelled(); throw e; }
}
const parseJSON = (s: string): unknown => { try { return JSON.parse(s); } catch (e) { return null; } };
/* Run one page tool for a provider: the result is a string (an error becomes "Error: ..." so the model carries on). */
async function runTool(tools: AITool[] | undefined, name: string | undefined, input: unknown, { signal, buffer, onToolDispatch }: AIStreamOpts) {
  const t = (tools || []).find(x => x.name === name);
  if (!t) return `Error: unknown tool ${name}`;
  if (typeof input === 'string') input = input.trim() ? parseJSON(input) : {};
  if (!input || typeof input !== 'object') return 'Error: tool input is not a JSON object';
  try {
    onToolDispatch();
    const r = await t.execute(input as Record<string, unknown>, { signal, buffer });
    const s = typeof r === 'string' ? r : JSON.stringify(r === undefined ? null : r);
    return s.length > 32000 ? s.slice(0, 32000) + '\n[truncated]' : s;
  } catch (e) { return 'Error: ' + (e && e.message || String(e)); }
}

/* ---------- backends ---------- */

/* Sample codes that mean "not usable here or right now" (sample.d.ts): another backend may answer. */
const SAMPLE_TRANSIENT = new Set(['tools_unavailable', 'capability_disabled', 'capability_removed', 'not_declared', 'upstream_error']);
/* Claude through the artifact's sample capability: no system role, so instructions go in a leading
   user turn; page tools pass straight through; the tier comes from the preset or gptel-model. */
function makeClaude(): AIPageAdapter {
  return {
    async available() {
      if (!hasClaude()) return 'Claude sampling requires the published artifact; select a configured HTTP backend in your browser or use edwind';
      if (!(await useCap('sample'))) return 'Claude sampling is not available in this view';
      return true;
    },
    async stream(req, { onText, onToolDispatch, signal, buffer }) {
      const sample = await useCap('sample') as AISample | null;
      if (!sample) throw new AIError('unavailable', 'Claude sampling is not available in this view');
      const sys = req.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      const turns: { role: string; content: string }[] = [];
      if (sys) turns.push({ role: 'user', content: 'Instructions:\n' + sys });
      for (const m of req.messages) if (m.role === 'user' || m.role === 'assistant') turns.push({ role: m.role, content: m.content });
      if (!turns.length || turns[turns.length - 1].role !== 'user') turns.push({ role: 'user', content: 'Continue.' });
      const opts: AISampleOpts = { signal, cache: false, onText: u => onText(u.text) };
      const tier = ['quick', 'default', 'complex'].includes(req.model) ? req.model : req.modelTier || 'default';
      opts.modelTier = tier;
      if (req.model && req.model !== tier) opts.model = req.model;
      if (req.effort) opts.effort = req.effort;
      if (req.tools && req.tools.length) opts.tools = req.tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, execute: (input, ctx) => {
        onToolDispatch();
        return t.execute(input, { signal: ctx?.signal ?? signal, buffer });
      } }));
      try {
        const r = await sample(turns, opts);
        return { text: r.text, complete: !r.truncated, truncated: !!r.truncated, tier: r.modelTierApplied };
      } catch (e) {
        if (isAbort(e)) throw cancelled();
        const exhausted = e?.code === 'rate_limited' || e?.code === 'not_granted' || e?.code === 'sampling_disabled';
        throw new AIError('http', 'Claude sampling failed', { exhausted, transient: SAMPLE_TRANSIENT.has(e?.code) });
      }
    },
  };
}

/* OpenAI chat completions over fetch, with SSE streaming and the function-calling loop. Also
   covers xAI, OpenRouter, Groq, Mistral, Ollama and llama.cpp. */
function makeOpenAI(b: AIBackend, { storedKey, streamOn, headers: extra }: AIHttpOptions): AIPageAdapter {
  const url = b.endpoint;
  const transport: AIPageAdapter = {
    storedKey,
    available() { return httpUnavailable(streamOn) ?? transport._avail ?? (cspBlocked.has(hostOf(url)) ? SANDBOX : true); },
    async stream(req, opts) {
      const { onText, signal } = opts;
      const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
      const secret = storedKey ? getKey(b) : null;
      if (secret) headers.authorization = 'Bearer ' + secret;
      const msgs: AIOpenAIWireMsg[] = [];
      for (const m of req.messages) if (m.role === 'system' || m.role === 'user' || m.role === 'assistant') msgs.push({ role: m.role, content: m.content });
      const tools = req.tools && req.tools.length ? req.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema || { type: 'object', properties: {} } } })) : undefined;
      /* OpenAI reasoning models (o-series, gpt-5 except -chat) take only the default temperature, and
         api.openai.com wants max_completion_tokens (max_tokens is refused by those models). Other
         compatible servers, and routed names like openai/gpt-5.5, keep max_tokens. */
      const bare = String(req.model || '').replace(/^.*\//, ''), reasoning = /^(o\d|gpt-5)/i.test(bare) && !/-chat/i.test(bare);
      const tokensParam = hostOf(url) === 'api.openai.com' || (reasoning && bare === req.model) ? 'max_completion_tokens' : 'max_tokens';
      let text = '', usage: unknown;
      const maxRounds = req.maxRounds || 8;
      for (let round = 0; round < maxRounds; round++) {
        const body: Record<string, unknown> = { model: req.model, messages: msgs, stream: streamOn };
        if (tools) body.tools = tools;
        if (req.maxTokens) body[tokensParam] = req.maxTokens;
        if (typeof req.temperature === 'number' && !reasoning) body.temperature = req.temperature;
        const resp = await doFetch(transport, url, headers, body, signal);
        let content = '', finish: string | null = null;
        const calls: { id: string; name: string; args: string }[] = [];
        if (streamOn && /text\/event-stream/.test(resp.headers.get('content-type') || '')) {
          await readSSE(resp, d => {
            const j = parseJSON(d) as AIOpenAIAnswer | null; if (!j) return;
            if (j.error) throw streamError(b.name, j.error);
            if (j.usage) usage = j.usage;
            const ch = j.choices && j.choices[0]; if (!ch) return;
            if (ch.finish_reason) finish = ch.finish_reason;
            const delta: AIOpenAIMsg = ch.delta || ch.message || {};
            if (typeof delta.content === 'string' && delta.content) { content += delta.content; onText(joinRounds(text, content)); }
            for (const tc of delta.tool_calls || []) {
              const i = typeof tc.index === 'number' ? tc.index : calls.length;
              const c = calls[i] || (calls[i] = { id: '', name: '', args: '' });
              if (tc.id) c.id += tc.id;
              if (tc.function) { if (tc.function.name) c.name += tc.function.name; if (tc.function.arguments) c.args += tc.function.arguments; }
            }
          });
        } else {
          const j = parseJSON(await resp.text()) as AIOpenAIAnswer | null;
          if (!j) throw new AIError('http', `${b.name}: unreadable answer`);
          if (j.error) throw streamError(b.name, j.error);
          usage = j.usage;
          finish = j.choices && j.choices[0] && j.choices[0].finish_reason || null;
          const m: AIOpenAIMsg = j.choices && j.choices[0] && j.choices[0].message || {};
          if (typeof m.content === 'string') { content = m.content; onText(joinRounds(text, content)); }
          for (const tc of m.tool_calls || []) calls.push({ id: tc.id || '', name: tc.function && tc.function.name || '', args: tc.function && tc.function.arguments || '' });
        }
        text = joinRounds(text, content);
        const live = calls.filter(Boolean);
        if (!live.length) return { text, usage, complete: finish === 'stop', truncated: finish === 'length' };
        msgs.push({ role: 'assistant', content: content || null, tool_calls: live.map((c, i) => ({ id: c.id || 'call_' + i, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })) });
        for (let i = 0; i < live.length; i++) {
          if (signal && signal.aborted) throw cancelled(text);
          const r = await runTool(req.tools, live[i].name, live[i].args, opts);
          msgs.push({ role: 'tool', tool_call_id: live[i].id || 'call_' + i, content: r });
        }
      }
      /* Still asking for tools after the last allowed round: say so instead of passing this off as the answer. */
      return { text, usage, complete: false, truncated: true, rounds: maxRounds };
    },
  };
  return transport;
}

/* The Anthropic Messages API: x-api-key, SSE content_block events, and the tool_use / tool_result loop. */
function makeAnthropic(b: AIBackend, { storedKey, streamOn, headers: extra }: AIHttpOptions): AIPageAdapter {
  const url = b.endpoint;
  const transport: AIPageAdapter = {
    storedKey,
    available() { return httpUnavailable(streamOn) ?? transport._avail ?? (cspBlocked.has(hostOf(url)) ? SANDBOX : true); },
    async stream(req, opts) {
      const { onText, signal } = opts;
      const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true', ...extra };
      const secret = storedKey ? getKey(b) : null;
      if (secret) headers['x-api-key'] = secret;
      const system = req.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
      const msgs: { role: string; content: string | unknown[] }[] = [];
      for (const m of req.messages) {
        if (m.role !== 'user' && m.role !== 'assistant') continue;
        const last = msgs[msgs.length - 1];
        if (last && last.role === m.role && typeof last.content === 'string') last.content += '\n\n' + m.content;
        else msgs.push({ role: m.role, content: m.content });
      }
      if (!msgs.length || msgs[msgs.length - 1].role !== 'user') msgs.push({ role: 'user', content: 'Continue.' });
      const tools = req.tools && req.tools.length ? req.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema || { type: 'object', properties: {} } })) : undefined;
      let text = '', usage: unknown;
      const maxRounds = req.maxRounds || 8;
      for (let round = 0; round < maxRounds; round++) {
        const body: Record<string, unknown> = { model: req.model, max_tokens: req.maxTokens || 4096, messages: msgs, stream: streamOn };
        if (system) body.system = system;
        if (tools) body.tools = tools;
        if (req.effort) body.output_config = { effort: req.effort };
        const resp = await doFetch(transport, url, headers, body, signal);
        const blocks: AIAnthropicBlock[] = [];
        let content = '', stop: string | null | undefined = null;
        const addText = (s: string | undefined) => { if (!s) return; content += s; onText(joinRounds(text, content)); };
        if (streamOn && /text\/event-stream/.test(resp.headers.get('content-type') || '')) {
          await readSSE(resp, d => {
            const j = parseJSON(d) as AIAnthropicEvent | null; if (!j) return;
            switch (j.type) {
              case 'content_block_start': blocks[j.index] = { type: j.content_block.type, id: j.content_block.id, name: j.content_block.name, text: j.content_block.text || '', json: '' }; break;
              case 'content_block_delta': {
                const bl = (blocks[j.index] || (blocks[j.index] = { type: 'text', text: '', json: '' })) as AIAnthropicBlock & { text: string; json: string };
                if (j.delta.type === 'text_delta') { bl.text += j.delta.text; addText(j.delta.text); }
                else if (j.delta.type === 'input_json_delta') bl.json += j.delta.partial_json;
                break;
              }
              case 'message_delta': if (j.delta && j.delta.stop_reason) stop = j.delta.stop_reason; if (j.usage) usage = j.usage; break;
              case 'error': throw streamError(b.name, j.error);
              default: break;
            }
          });
        } else {
          const j = parseJSON(await resp.text()) as AIAnthropicAnswer | null;
          if (!j) throw new AIError('http', `${b.name}: unreadable answer`);
          if (j.type === 'error') throw streamError(b.name, j.error);
          stop = j.stop_reason; usage = j.usage;
          for (const c of j.content || []) {
            if (c.type === 'text') { blocks.push({ type: 'text', text: c.text }); addText(c.text); }
            else if (c.type === 'tool_use') blocks.push({ type: 'tool_use', id: c.id, name: c.name, json: JSON.stringify(c.input || {}) });
          }
        }
        text = joinRounds(text, content);
        const uses = blocks.filter(x => x && x.type === 'tool_use');
        if (!uses.length || stop !== 'tool_use') return { text, usage, complete: stop === 'end_turn' || stop === 'stop_sequence', truncated: stop === 'max_tokens' };
        const assistant: { type: string; text?: string; id?: string; name?: string; input?: unknown }[] = [];
        for (const x of blocks) {
          if (!x) continue;
          if (x.type === 'text' && x.text) assistant.push({ type: 'text', text: x.text });
          else if (x.type === 'tool_use') assistant.push({ type: 'tool_use', id: x.id, name: x.name, input: parseJSON(x.json || '{}') || {} });
        }
        msgs.push({ role: 'assistant', content: assistant });
        const results: { type: string; tool_use_id: string | undefined; content: string }[] = [];
        for (const u of uses) {
          if (signal && signal.aborted) throw cancelled(text);
          results.push({ type: 'tool_result', tool_use_id: u.id, content: await runTool(req.tools, u.name, parseJSON(u.json || '{}') || {}, opts) });
        }
        msgs.push({ role: 'user', content: results });
      }
      return { text, usage, complete: false, truncated: true, rounds: maxRounds };
    },
  };
  return transport;
}

/* A chat tool on one of the viewer's claude.ai connectors, through the artifact's mcp capability:
   callTool(server, tool, {messages, model}); the answer is payload.text, payload.content, or the
   result's text blocks. No streaming; page tools are not offered (the connector cannot call back). */
function makeMcp(b: AIBackend, { server, tool }: AIMcpTarget): AIPageAdapter {
  return {
    async available() {
      if (!hasClaude()) return 'Claude connectors require the published artifact; select a configured HTTP backend in your browser or use edwind';
      if (!(await useCap('mcp'))) return `the mcp capability is not available in this view: publish with capabilities {mcp: {servers: [{server: "${server}", tools: ["${tool}"]}]}}`;
      return true;
    },
    async stream(req, { onText, onToolDispatch, signal }) {
      const mcp = await useCap('mcp') as AIMcp | null;
      if (!mcp) throw new AIError('unavailable', 'the mcp capability is not available in this view');
      let res: AIMcpResult;
      // The connector call itself is a dispatch; a failed response does not prove it had no effects.
      onToolDispatch();
      try { res = await mcp.callTool(server, tool, { messages: req.messages.map(m => ({ role: m.role, content: m.content })), model: req.model }, { signal }); }
      catch (e) {
        if (isAbort(e)) throw cancelled();
        throw new AIError('http', `${b.name}: connector request failed`);
      }
      const p = res?.payload as string | { text?: unknown; content?: unknown; isError?: boolean } | null | undefined;
      const blocksText = (c: unknown) => Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text).join('') : typeof c === 'string' ? c : '';
      let text = typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : p && p.content !== undefined ? blocksText(p.content) : blocksText(res && res.content);
      text = String(text || '');
      if (!text) throw new AIError('empty', `${b.name}: empty answer`);
      onText(text);
      return { text, complete: res?.isError !== true && !(p && typeof p === 'object' && p.isError) };
    },
  };
}
const pageAdapters = new WeakMap<AIBackend, AIPageAdapter>();
function mcpTarget(endpoint: string): AIMcpTarget {
  const k = endpoint.indexOf('/');
  return { server: k < 0 ? endpoint : endpoint.slice(0, k), tool: k < 0 ? 'chat' : endpoint.slice(k + 1) };
}
const pageBackendHost: EdAIBackendHost = {
  credential(value, legacy) {
    if (value === false || (legacy && value instanceof Sym && value.name === 'store')) return false;
    return signal('wrong-type-argument', 'AI credentials must be set with M-x gptel-set-api-key, not passed from Scheme');
  },
  bind(b, options) {
    if (pageAdapters.has(b)) return;
    const http = { storedKey: options.key === 'store', streamOn: options.stream !== false, headers: options.headers ?? {} };
    let transport: AIPageAdapter;
    switch (b.adapter) {
      case 'artifact-sample': transport = makeClaude(); break;
      case 'openai-chat': transport = makeOpenAI(b, http); break;
      case 'anthropic': transport = makeAnthropic(b, http); break;
      case 'artifact-mcp': transport = makeMcp(b, mcpTarget(b.endpoint)); break;
      default: return signal('user-error', `ai-register-backend!: adapter ${b.adapter} is not available here`);
    }
    pageAdapters.set(b, transport);
  },
};
backendHost = pageBackendHost;
function mcpManifest() {
  const servers = new Map<string, Set<string>>();
  for (const b of backends.values()) {
    if (b.adapter !== 'artifact-mcp') continue;
    const { server, tool } = mcpTarget(b.endpoint);
    if (!servers.has(server)) servers.set(server, new Set());
    servers.get(server)!.add(tool);
  }
  return { servers: [...servers].map(([server, tools]) => ({ server, tools: [...tools] })) };
}

/* ---------- presets and tools, in the neutral form ---------- */
const presets: Record<string, AIPreset> = {};
const TOOLS: Record<string, AITool> = Object.create(null);
const modelSchemeEnabled = () => L.get('ai-allow-model-scheme') === true;
function defTool(name: string, description: string, inputSchema: object, execute: AITool['execute']) { TOOLS[name] = { name, description, inputSchema, execute }; }
/* Feed the key of command NAME at the next safe point: the command loop parked at top level with no
   operator, prefix key, register name or minibuffer waiting for a key. A key fed earlier would be read
   by that reader as its argument and the command would be lost. */
function feedAtTopLevel(name: string) {
  const k = `<cmd:${name}>`;
  if (globalThis.EdPool && typeof EdPool.deliver === 'function') EdPool.deliver(() => Ed.feedKey(k));
  else Ed.feedKey(k);
}
/* Confirmations run inside the command loop (the minibuffer is a recursive edit there): the tool
   queues its question and feeds a command key; gptel-confirm asks and answers the promise. An aborted
   request withdraws its question and counts as declined. */
const confirms: { prompt: string; preview: string; cancel: EdPromptCancel; settle(ok: boolean): void }[] = [];
function confirmInLoop(prompt: string, signal: AbortSignal | undefined, preview: string) {
  if (signal?.aborted) return Promise.resolve(false);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  const c = { prompt, preview, cancel, settle(ok: boolean) { signal?.removeEventListener('abort', abort); resolve(ok); } };
  const abort = () => {
    const i = confirms.indexOf(c);
    if (i >= 0) confirms.splice(i, 1);
    cancel.cancelled = true; cancel.onCancel?.(); c.settle(false);
  };
  confirms.push(c);
  signal?.addEventListener('abort', abort, { once: true });
  feedAtTopLevel('gptel-confirm');
  return promise;
}
const aborted = (ctx: AIToolCtx | undefined) => !!(ctx && ctx.signal && ctx.signal.aborted);
CMD('gptel-confirm', async () => {
  const c = confirms.shift();
  if (!c) return [];
  let ok = false;
  let preview: { key(k: string): boolean; close(): void } | undefined;
  try {
    preview = Ed.aiRewritePreview(c.preview, '*Standalone AI Review*', true);
    ok = (await Ed.readMini(c.prompt + ' (type yes; PgUp/PgDn to review) ', '', null,
      { cancel: c.cancel, onKey: preview.key })).trim().toLowerCase() === 'yes';
  } finally { preview?.close(); c.settle(ok && !c.cancel.cancelled); }
  return [];
}, '', 'Answer a pending tool confirmation (used by gptel tools; not for M-x).', () => false);
const bufNamed = (name: string) => E.buffers.find(b => b.name === name) || E.buffers.find(b => b.file === name);
defTool('list_buffers', 'List the open buffers: name, mode, size and file. Returns one line per buffer.', { type: 'object', properties: {} },
  async (_, ctx) => {
    const text = E.buffers.filter(b => !b.minibuf && !b.file?.startsWith(OLD_KEY_FILE_PFX))
      .map(b => `${b.name}\t${b.mode}\t${b.rope.length} chars${b.file ? '\t' + b.file : ''}`).join('\n');
    return await confirmInLoop('Share the listed buffers with the model?', ctx?.signal, JSON.stringify(text)) ? text : 'The user declined.';
  });
defTool('read_buffer', 'Return the text of an open buffer by name (the first 30000 characters). Use list_buffers for the names.',
  { type: 'object', properties: { name: { type: 'string', description: 'Buffer name' } }, required: ['name'] },
  async ({ name }, ctx) => {
    const b = bufNamed(String(name));
    if (!b || b.file?.startsWith(OLD_KEY_FILE_PFX) || b.name.startsWith(OLD_KEY_FILE_PFX)) return 'No such shareable buffer.';
    const t = b.rope.slice(0, 30000), text = b.rope.length > 30000 ? t + '\n[truncated]' : t;
    const preview = `Buffer: ${JSON.stringify(b.name)}\nContent: ${JSON.stringify(text)}`;
    return await confirmInLoop('Share the reviewed buffer text with the model?', ctx?.signal, preview) ? text : 'The user declined.';
  });
/* Pure so it can run in a worker: FILES is [[name, text], ...]. */
function grepFiles(a: { regex: string; flags?: string; files: [name: string, text: string][]; max: number }) {
  const re = new RegExp(a.regex, 'i' + (a.flags || '')), out: string[] = [];
  for (const [name, text] of a.files) {
    let pos = 0, line = 1;
    while (pos <= text.length && out.length < a.max) {
      const k = text.indexOf('\n', pos), end = k < 0 ? text.length : k, s = text.slice(pos, end);
      if (re.test(s)) out.push(`${name}:${line}: ${s.slice(0, 200)}`);
      if (k < 0) break;
      pos = k + 1; line++;
    }
    if (out.length >= a.max) break;
  }
  return out.join('\n');
}
if (globalThis.EdPool && typeof EdPool.define === 'function') { try { EdPool.define('gptel-grep', grepFiles); } catch (e) { /* main thread */ } }
defTool('grep', 'Search the saved files (and, optionally, only those whose name contains FILE) for a regular expression. Returns file:line: text, at most 200 matches.',
  { type: 'object', properties: { regex: { type: 'string' }, file: { type: 'string', description: 'Only files whose name contains this' } }, required: ['regex'] },
  async ({ regex, file }, ctx) => {
    try { new RegExp(String(regex)); } catch (e) { throw new Error('bad regex: ' + e.message); }
    const names = Ed.Store.list().filter(n => !n.startsWith(OLD_KEY_FILE_PFX) && (!file || n.includes(String(file))));
    const files = names.map((n): [string, string] => [n, Ed.Store.get(n) || '']);
    const args = { regex: String(regex), files, max: 200 };
    let result: string | undefined;
    if (globalThis.EdPool && EdPool.ok && typeof EdPool.run === 'function') { try { result = await EdPool.run<string>('gptel-grep', args); } catch { /* fall through */ } }
    const text = (result ?? grepFiles(args)) || '(no matches)';
    return await confirmInLoop('Share the reviewed search results with the model?', ctx?.signal, JSON.stringify(text)) ? text : 'The user declined.';
  });
defTool('eval_scheme', 'Evaluate Scheme code in the editor and return the printed result. The user confirms first.',
  { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  async ({ code }, ctx) => {
    if (!modelSchemeEnabled()) return 'Scheme is disabled.';
    if (typeof code !== 'string') return 'Expected Scheme code as a string.';
    const b = ctx?.buffer ?? cur(), signal = ctx?.signal;
    const preview = `Run this Scheme code once in buffer ${JSON.stringify(b.name)}? This is NOT a sandbox.\n`
      + 'The code has your editor permissions; its result is sent to the model. Backslashes in the display are escaped.\n\n'
      + code.replaceAll('\\', '\\\\');
    if (!await confirmInLoop('Run the reviewed Scheme code once?', signal, preview)) return 'The user declined.';
    if (!modelSchemeEnabled() || signal?.aborted || !alive(b)) return 'Scheme invocation was withdrawn.';
    const previous = E.current;
    try { E.current = b; return L.write(Ed.asAgent(() => L.evalText(code))); }
    catch (e) { throw new Error(Ed.errorText(e)); }
    finally { E.current = previous; }
  });
defTool('insert_text', 'Insert text at point in a buffer (the current one unless BUFFER is given). The user confirms first.',
  { type: 'object', properties: { text: { type: 'string' }, buffer: { type: 'string' } }, required: ['text'] },
  async ({ text, buffer }, ctx) => {
    const b = buffer ? bufNamed(String(buffer)) : ctx?.buffer ?? cur();
    if (!b) throw new Error('no buffer named ' + buffer);
    const content = String(text), pos = b.pt, ver = b.ver;
    if (!await confirmInLoop('Insert the reviewed text?', ctx?.signal,
      `Buffer: ${JSON.stringify(b.name)}\nOffset: ${pos + 1}\nText: ${JSON.stringify(content)}`)) return 'The user declined.';
    if (aborted(ctx) || !alive(b) || b.pt !== pos || b.ver !== ver) return 'Insertion target changed or request aborted.';
    Ed.insertText(b, content); Ed.render(); return 'Inserted.';
  });
defTool('write_file', 'Save CONTENT as the file NAME (replacing it). The user confirms first.',
  { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' } }, required: ['name', 'content'] },
  async ({ name, content }, ctx) => {
    const target = String(name), text = String(content);
    if (!await confirmInLoop('Replace the reviewed file?', ctx?.signal,
      `File: ${JSON.stringify(target)}\nNew content: ${JSON.stringify(text)}`)) return 'The user declined.';
    if (aborted(ctx)) throw new Error('request aborted');
    writeFile(target, text); return 'Wrote ' + target;
  });
defTool('remember', 'Save one durable fact about the user or their preferences to long-term memory, shown in future conversations.',
  { type: 'object', properties: { fact: { type: 'string', description: 'One self-contained sentence' } }, required: ['fact'] },
  async ({ fact }, ctx) => {
    const target = memoryFile(), text = String(fact).trim(), signal = ctx?.signal;
    if (!await confirmInLoop('Save the reviewed memory entry?', signal,
      `File: ${JSON.stringify(target)}\nNew entry: ${JSON.stringify(text)}`)) return 'The user declined.';
    if (signal?.aborted || memoryFile() !== target) throw new Error('memory target changed or request aborted');
    remember(target, text); return 'Saved to memory.';
  });

/* Save a file and keep a visiting buffer in step. */
function writeFile(name: string, content: string) {
  const b = Ed.findLocalFile(name);
  const format = b?.fileFormat ?? Ed.host.files?.readDisk?.(name) ?? undefined;
  if (format?.binary) signal('user-error', 'Cannot replace a binary file with text');
  Ed.Store.set(name, content, format);
  if (b) { const pt = b.pt; Ed.replaceText(b, 0, b.rope.length, content); b.pt = Math.min(pt, b.rope.length); b.modified = false; }
}
const today = () => new Date().toISOString().slice(0, 10);
const memoryFile = () => String(L.get('gptel-memory-file'));
const chatDir = () => String(L.get('gptel-chat-directory'));
const MEMORY_HEADING = '# Assistant memory\n\n#memory\n\n';
function ensureLocalNoteParent(name: string) {
  const files = Ed.host.files;
  if (files?.tree && !Ed.sync?.started) {
    const path = files.resolve(name), parent = path.slice(0, path.lastIndexOf('/') + 1);
    if (parent && !files.exists(parent)) files.tree.mkdir(parent);
  }
}
function saveNewChatFile(name: string, content: string) {
  ensureLocalNoteParent(name);
  Ed.Store.set(name, content);
}
function ensureMemory(target = memoryFile()) {
  if (Ed.Store.get(target) === null) saveNewChatFile(target, MEMORY_HEADING);
}
function remember(target: string, fact: string) {
  ensureMemory(target);
  writeFile(target, (Ed.Store.get(target) || '') + `- [${today()}] ${fact}\n`);
}
function memoryText() { const t = Ed.Store.get(memoryFile()) || ''; return t.length > 20000 ? t.slice(-20000) : t; }

/* ---------- requests: build, send with fallback ---------- */
function presetNamed(name: string) { const p = presets[name]; if (!p) signal('user-error', `No gptel preset named ${name}`); return p; }
const strOf = (x: SchemeValue) => x instanceof Sym ? x.name : typeof x === 'string' ? x : null;
function modelFor(b: AIBackend, req: AIRequest) {
  const primary = req.backend || String(L.get('gptel-backend'));
  let m = b.name === primary ? strOf(L.get('gptel-model')) : null;
  if (!m && req.presetBackend === b.name) m = req.presetModel;
  if (typeof m === 'string' && m) return m;
  const tier = req.modelTier || 'default';
  if (b.adapter === 'artifact-sample') return tier;
  const tierModel = b.tiers[tier] ?? b.tiers.default;
  if (tierModel) return tierModel;
  const ms = b.models;
  if (!ms.length) return req.presetModel || b.model || 'default';
  return tier === 'complex' ? ms[ms.length - 1] : ms[0];
}
/* Try the current backend, then explicitly approved fallbacks, only before any output or tool dispatch. */
async function send(req: AIRequest, { onText, signal, onStart, buffer }: {
  onText: (t: string) => void; signal?: AbortSignal; onStart?: (b: AIBackend, model: string) => void; buffer?: EdBuffer;
}): Promise<AISendResult> {
  req = { ...req, messages: req.messages.map(({ role, content }) => ({ role, content })),
    tools: req.tools.flatMap(t => t.name !== 'eval_scheme' ? [t] : modelSchemeEnabled() ? [TOOLS.eval_scheme] : []) };
  const primary = req.backend || String(L.get('gptel-backend'));
  const names = [primary, ...arr(L.get('gptel-fallback-backends')).map(x => x instanceof Sym ? x.name : String(x))].filter((n, i, a) => a.indexOf(n) === i);
  const tried: string[] = [];
  const first = backends.get(primary), firstTransport = first && pageAdapters.get(first);
  const firstOrigin = first && (first.adapter === 'openai-chat' || first.adapter === 'anthropic') ? httpEndpoint(first.endpoint).origin : null;
  const initiallyKeyed = !!(first && firstTransport?.storedKey && getKey(first));
  for (const name of names) {
    if (signal?.aborted) throw cancelled();
    const b = backends.get(name), transport = b && pageAdapters.get(b);
    if (!b || !transport) { tried.push(`${name}: no such backend on this frame`); continue; }
    const origin = b.adapter === 'openai-chat' || b.adapter === 'anthropic' ? httpEndpoint(b.endpoint).origin : null;
    const keyed = !!(transport.storedKey && getKey(b));
    if (name !== primary && origin !== firstOrigin && (initiallyKeyed || keyed)) {
      tried.push(`${name}: credential-bound request cannot fall back to another origin`); continue;
    }
    let ok: unknown;
    try { ok = await transport.available(); } catch { ok = 'unavailable'; }
    if (signal?.aborted) throw cancelled();
    if (ok !== true) { tried.push(`${name}: ${ok}`); continue; }
    const r = { ...req, model: modelFor(b, req) };
    const intent = name === primary ? 'Send the reviewed request?' : 'Send the reviewed request to the fallback?';
    const review = [
      'Standalone AI: outside the edwind source rules and approval guarantee.',
      'Messages below are exact. Quoted strings use JSON escapes. Lines may wrap.',
      `Recipient: ${JSON.stringify(b.name)} (${JSON.stringify(b.endpoint)})`,
      `Model: ${JSON.stringify(r.model)}`,
      `Tools: ${JSON.stringify(r.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))}`,
      ...r.messages.map(({ role, content }) => `${role}: ${JSON.stringify(content)}`),
    ].join('\n\n');
    if (!await confirmInLoop(intent, signal, review)) {
      if (signal?.aborted) throw cancelled();
      if (name === primary) throw new AIError('unavailable', 'request declined');
      tried.push(`${name}: fallback declined`); continue;
    }
    if (signal?.aborted) throw cancelled();
    if (backends.get(name) !== b || (buffer && !alive(buffer))) throw new AIError('unavailable', 'Request target changed during approval');
    if (keyed !== !!(transport.storedKey && getKey(b)))
      throw new AIError('unavailable', 'Credential availability changed during approval');
    if (r.tools.some(t => t.name === 'eval_scheme') && !modelSchemeEnabled())
      throw new AIError('unavailable', 'Scheme was disabled during approval');
    if (onStart) onStart(b, r.model);
    let committed = false;
    try {
      const res = await transport.stream(r, {
        onText(t) { if (t) committed = true; onText(t); },
        onToolDispatch() { committed = true; },
        signal,
        buffer,
      });
      return { ...res, backend: b, model: r.model, tried };
    } catch (e) {
      if (!(e instanceof AIError)) e = isAbort(e) ? cancelled() : new AIError('error', `${name}: model transport failed`);
      /* Never restart after output or a page tool dispatch, even for exhaustion. */
      if (e.code === 'cancelled' || committed || e.text || !(e.exhausted || e.transient)) throw e;
      tried.push(`${name}: ${e.message}`);
    }
  }
  throw new AIError('unavailable', tried.length === 1 ? tried[0] : 'no backend answered: ' + tried.join('; '));
}
function buildRequest(preset: AIPreset, messages: AIMessage[], opts?: Partial<AIRequest>) {
  const req: AIRequest = { messages, tools: [], modelTier: preset.modelTier || 'default', backend: preset.backend || null, presetBackend: preset.backend || null, presetModel: preset.model || null, maxRounds: Number(L.get('gptel-max-rounds')) || 8 };
  if (preset.temperature !== undefined) req.temperature = preset.temperature;
  if (preset.maxTokens) req.maxTokens = preset.maxTokens;
  const effort = L.get('gptel-effort'); if (typeof effort === 'string') req.effort = effort;
  for (const n of preset.tools || []) { const t = TOOLS[n]; if (t && (n !== 'eval_scheme' || modelSchemeEnabled())) req.tools.push(t); }
  const result = Object.assign(req, opts || {});
  if (opts?.tools && !modelSchemeEnabled()) result.tools = opts.tools.filter(t => t.name !== 'eval_scheme');
  return result;
}
function systemFor(preset: AIPreset) {
  let s = preset.system || '';
  if (preset.memory) s = (s ? s + '\n\n' : '') + 'Long-term memory about the user:\n' + memoryText();
  return s;
}

/* ---------- Markdown chat notes ---------- */
const MARKDOWN_FILE = /\.(?:md|markdown|mdown)$/i;
const USER_HEADING = '## You';
const NEW_PROMPT = USER_HEADING + '\n\n';
const chatRole = (line: string) => /^## You[ \t]*$/.test(line) ? 'user' : /^## Assistant(?: — .+)?[ \t]*$/.test(line) ? 'assistant' : null;
function isChat(b: EdBuffer | null | undefined, notesRoot?: string) {
  if (!b) return false;
  if (b.name === '*gptel*') return true;
  if (!b.file || !MARKDOWN_FILE.test(b.file)) return false;
  const root = notesRoot ?? (b.shared ? String(L.get('notes-directory') || '') : '');
  const prefix = root.replace(/\/$/, '');
  const names = (name: string) => root && !name.startsWith('/') ? `${prefix}/${name}` : Ed.host.files?.resolve(name) ?? name;
  const file = names(b.file), dir = names(chatDir()).replace(/\/$/, '') + '/';
  return file.startsWith(dir) && file !== names(memoryFile());
}
function nextFence(line: string, open: string | null) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return open;
  const [, run, info] = match;
  if (open) return run.startsWith(open) && !info.trim() ? null : open;
  return run[0] !== '`' || !info.includes('`') ? run : null;
}
function openFence(text: string) {
  let fence: string | null = null;
  for (const line of text.split('\n')) fence = nextFence(line, fence);
  return fence || '';
}
/* Keep arbitrary Markdown intact. Escape only reserved turn headings outside code; on completion
   close any unfinished fence so the next prompt is not swallowed. */
function chatMarkdown(text: string, final: boolean) {
  let fence: string | null = null;
  const out = text.replace(/^.*$/gm, line => {
    const previous = fence;
    fence = nextFence(line, fence);
    return !previous && !fence && chatRole(line) ? '\\' + line : line;
  });
  return final && fence ? out + (out.endsWith('\n') ? '' : '\n') + fence : out;
}
function parseChat(text: string) {
  const turns: AIChatTurn[] = [];
  let turn: AIChatTurn | null = null, fence: string | null = null;
  for (const line of text.split('\n')) {
    const role = !fence && chatRole(line);
    if (role) { turn = { role, lines: [] }; turns.push(turn); }
    else { turn?.lines.push(line); fence = nextFence(line, fence); }
  }
  return turns.map(t => ({ role: t.role, content: t.lines.join('\n').trim() })).filter(t => t.content);
}
D('%ai-chat-markdown', 'text final?', 'Keep streamed Markdown from creating another chat turn.', ([text, final]: SchemeValue[]) =>
  chatMarkdown(str(text), final === true));
D('%ai-note-close-fence', 'text', 'The closing fence for the unmatched Markdown fence in TEXT, or an empty string.', ([text]: SchemeValue[]) =>
  openFence(str(text)));
// The session is a Markdown document. Keep model information and actual
// usage out of its text, so neither the provider nor a saved draft gets it.
function sessionSections(b: EdBuffer) {
  const title = '## Context\n', chat = '\n## Conversation\n';
  if (b.rope.slice(0, title.length) !== title)
    return signal('user-error', 'Restore the ## Context heading or switch to Markdown mode');
  const boundary = b.rope.slice(0, b.rope.length).indexOf(chat, title.length);
  if (boundary < 0 || !Markdown.headingLevel(b, boundary + 1))
    return signal('user-error', 'Restore the ## Conversation heading below ## Context');
  return [title.length + 1, boundary + 1, boundary + chat.length + 1];
}
D('%microagent-sections', '', 'Session context bounds and conversation start.', () =>
  sessionSections(cur()) ?? signal('user-error', 'Expected ## Context and ## Conversation headings'));

const priorLine = Ed.hooks.modeLine;
Ed.hooks.modeLine = b => {
  if (b.mode !== 'microagent-mode') return priorLine?.(b);
  const info = Ed.localValue(b, 'microagent--info') || 'Choose a model';
  const usage = Ed.localValue(b, 'microagent--usage');
  return [b.name, String(info) + (usage ? ' · ' + usage : '')];
};
D('%microagent-refresh', '', 'Read the editor owner’s model and preset for this session.', () => {
  const b = cur().mode === 'microagent-mode' ? cur() : Ed.getBuffer('*Microagent*');
  if (b?.mode === 'microagent-mode') void chatRpc('microagent-info').then(info => {
    if (Ed.bufferLive(b) && b.mode === 'microagent-mode' && typeof info === 'string') {
      Ed.setLocal(b, 'microagent--info', info);
      Ed.scheduleRender();
    }
  }).catch(e => Ed.message(Ed.errorText(e)));
  return false;
});

// A topic is opt-in. Markdown supplies the heading levels (including its
// fence/front-matter rules). Keep each ancestor's own text, skipping siblings.
function chatTopic(b: EdBuffer, text: string, from: number, end: number) {
  const path: { level: number; start: number; end: number; settings?: SchemeValue }[] = [];
  let pos = from, belowHeading = -1, seenTopic = false, last: typeof path[number] | undefined;
  const replies = b.textProperties?.get('ai-role');
  for (const raw of text.split('\n')) {
    if (pos >= end) break;
    const start = pos;
    pos += raw.length + 1;
    if (replies?.some(s => s.s <= start - 1 && start - 1 < s.e && s.value === intern('assistant'))) continue;
    const level = raw.startsWith('#') && Markdown.headingLevel(b, start - 1);
    if (level) {
      if (last) last.end = start;
      while (path.length && path.at(-1)!.level >= level) path.pop();
      last = { level, start, end };
      path.push(last);
      belowHeading = pos;
    } else if (last && raw.startsWith('<!-- ai:topic') && start === belowHeading) {
      const match = /^<!-- ai:topic((?: [a-z-]+="[^"<>]*")*) -->\s*$/.exec(raw);
      if (!match) return signal('user-error', 'Invalid Markdown topic settings');
      seenTopic = true;
      last.start = pos;
      last.settings = chatAttributes('user', match[1]);
    }
  }
  if (!seenTopic) return null;
  const i = path.findLastIndex(h => h.settings !== undefined);
  // A sibling outside a closed topic starts afresh.
  return path.slice(i < 0 ? -1 : i);
}

function chatAttributes(kind: string, attributes: string) {
  const allowed = kind === 'user' ? ['preset', 'temperature', 'max-tokens', 'tools']
    : kind === 'call' ? ['id', 'name'] : kind === 'result' ? ['id', 'outcome'] : [];
  const attrs = new Map<string, string>();
  for (const [, key, value] of attributes.matchAll(/ ([a-z-]+)="([^"]*)"/g)) {
    if (!allowed.includes(key) || !value || attrs.has(key)) return signal('user-error', 'microagent: invalid ' + kind + ' attribute: ' + key);
    attrs.set(key, value);
  }
  return listOf([...attrs].map(([k, v]) => L.cons(intern(k), v)));
}
/* A narrow convention, not a second Markdown renderer. Only whole lines at column
   zero are structural. Positions are Scheme buffer positions, including when narrowed. */
function microagentRegions(text: string, base: number, point: number) {
  const regions: SchemeValue[][] = [];
  let active: { kind: string; start: number; attrs: SchemeValue } | undefined;
  let fence: string | null = null, comment = false, front = false, pos = base, through = 0;
  const fail = (why: string): never => signal('user-error', 'microagent: ' + why);
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd(), start = pos;
    pos += raw.length + 1;
    if (through && start > point && !active) break;
    // A reply can quote the control syntax without activating it on the next send.
    if (cur().textProperties?.get('ai-role')?.some(p => p.s <= start - 1 && start - 1 < p.e && p.value === intern('assistant'))) continue;
    if (start === base && line === '---') { front = true; continue; }
    if (front) { if (line === '---' || line === '...') front = false; continue; }
    if (comment) { comment = !line.includes('-->'); continue; }
    const previous = fence;
    fence = nextFence(line, fence);
    if (active && (active.kind === 'call' || active.kind === 'result')) {
      if (!previous && line !== '```json') return fail('expected a JSON fence at position ' + start);
      if (!fence) {
        regions.push([intern(active.kind), active.start, pos - 1, pos - 1, active.attrs]);
        active = undefined;
      }
      continue;
    }
    if (previous || fence) continue;
    if (!line.startsWith('<!-- ai:')) {
      comment = /^ {0,3}<!--/.test(line) && !line.includes('-->');
      continue;
    }
    if (line.startsWith('<!-- ai:topic ')) continue;
    const tag = /^<!-- ai:(user|context|assistant|call|result|end)((?: [a-z-]+="[^"<>]*")*) -->$/.exec(line);
    if (!tag) return fail('invalid marker at position ' + start);
    const [, kind, attributes] = tag;
    if (kind === 'end') {
      if (!active || attributes) return fail('unexpected end at position ' + start);
      const end = start + raw.length;
      regions.push([intern(active.kind), active.start, Math.max(active.start, start - 1), end, active.attrs]);
      if (active.kind === 'user') {
        through = regions.length;
        if (point <= end) return regions;
      }
      active = undefined;
      continue;
    }
    if (active) fail('missing <!-- ai:end --> before position ' + start);
    active = { kind, start: pos, attrs: chatAttributes(kind, attributes) };
  }
  if (!active && !regions.length) return null;
  if (active || !through) fail('place point in a complete <!-- ai:user --> … <!-- ai:end --> prompt');
  return regions.slice(0, through);
}
// Normal mode rests ON a character. Other callers already pass a gap.
function microagentRange(b: EdBuffer) {
  const visual = E.evil && EC.stateOf(b) === 'visual';
  if (visual) return EC.visualBounds(b);
  if (b.markActive && b.mark !== null && b.mark !== b.pt) return [Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)];
  const end = E.evil && EC.stateOf(b) === 'normal' && b.rope.charCodeAt(b.pt) !== 10
    ? Math.min(b.restriction?.e ?? b.rope.length, EC.graphemeEdge(b, b.pt, true)) : b.pt;
  return [end, end];
}
D('%ai-send-range', '', 'Return the selected region or insertion gap as zero-based offsets.', () => microagentRange(cur()));

D('%ai-note-regions', 'from to point mark', 'Return #(format blocks) with one-based buffer spans. An active selection takes precedence over all history.', ([lo, hi, pt, mark]: SchemeValue[]) => {
  const b = cur(), from = L.S.int(lo), to = L.S.int(hi), point = L.S.int(pt);
  const selected = typeof mark === 'number' && mark !== point;
  const start = selected ? Math.min(mark, point) : from, end = selected ? Math.max(mark, point) : point;
  if (start < from || end > to) return signal('user-error', 'Selection outside the accessible buffer');
  if (selected) {
    if (!b.rope.slice(start - 1, end - 1).trim()) return signal('user-error', 'Empty selection');
    return [intern('plain'), listOf([[intern('user'), start, end, end, NIL]])];
  }
  const sections = b.mode === 'microagent-mode' && sessionSections(b);
  const conversation = sections ? sections[2] : from;
  const context: SchemeValue[][] = [];
  if (sections) {
    if (from !== 1 || to !== b.rope.length + 1) return signal('user-error', 'Widen the session to include its context');
    if (point < conversation) return signal('user-error', 'Use C-c x to return to the conversation');
    const [a, z] = sections;
    if (b.rope.slice(a - 1, z - 1).trim()) context.push([intern('context'), a, z, z, NIL]);
  }
  const text = Markdown.isMarkdown(b) ? b.rope.slice(conversation - 1, to - 1) : '';
  const topic = text.includes('<!-- ai:topic') && chatTopic(b, text, conversation, point);
  const ranges = topic || [{ start: conversation, end }];
  const marked: SchemeValue[][] = [];
  if (text.includes('<!-- ai:')) {
    for (const range of ranges) {
      const part = topic ? b.rope.slice(range.start - 1, range.end - 1) : text;
      const blocks = microagentRegions(part, range.start, point);
      if (blocks) marked.push(...blocks);
    }
    if (marked.length) {
      // More specific per-turn attributes win over heading defaults.
      const last = marked.at(-1)!;
      if (topic && topic[0].settings) last[4] = listOf([...L.arr(last[4]), ...L.arr(topic[0].settings)]);
      return [intern('markdown'), listOf([...context, ...marked])];
    }
  }
  const spans: SchemeValue[][] = [];
  const add = (role: string, a: number, z: number) => {
    if (z > a && b.rope.slice(a - 1, z - 1).trim()) spans.push([intern(role), a, z, z, NIL]);
  };
  for (const {start, end} of ranges) {
    let at = start;
    for (const span of b.textProperties?.get('ai-role') ?? []) {
      if (span.s >= end - 1) break;
      if (span.e < start || span.value !== intern('assistant')) continue;
      add('user', at, span.s + 1);
      add('assistant', Math.max(start, span.s + 1), Math.min(end, span.e + 1));
      at = span.e + 1;
    }
    add('user', at, end);
  }
  if (topic && spans.length) spans.at(-1)![4] = topic[0].settings ?? NIL;
  if (spans.at(-1)?.[0] !== intern('user')) return signal('user-error', 'Type a prompt after the reply or select text to send');
  return [intern('plain'), listOf([...context, ...spans])];
});
D('%ai-note-answer', 'text', 'Quote reserved markers in generated text and close incomplete code fences.', ([value]: SchemeValue[]) => {
  let fence: string | null = null;
  const text = str(value).replace(/^.*$/gm, line => {
    const previous = fence;
    fence = nextFence(line, fence);
    if (previous || fence) return line;
    return line.replace(/^( {0,3})<!--/, '$1\\<!--');
  });
  return fence ? text + '\n' + fence : text;
});
function presetOfBuffer(b: EdBuffer) {
  const head = b.rope.slice(0, Math.min(b.rope.length, 2000)).split(/^## You[ \t]*$/m, 1)[0];
  const m = /^gptel-preset::[ \t]*(\S+)/m.exec(head);
  if (m && presets[m[1]]) return presets[m[1]];
  return presetNamed(String(L.get('gptel-preset')));
}
const labelFor = (b: AIBackend, model: string) => b.adapter === 'artifact-sample' ? 'Claude' : `${b.name} ${model}`;

/* The registry is the source of truth for one active request per buffer and explicit abort. */
const runningAnswers = () => Ed.jobs.list().filter(job => job.kind === 'ai' && job.state === 'running');
/* Legacy transports (including artifact sampling) still own their tool loops and send cumulative text. */
type AnswerDestination = {
  position?(): number;
  start?(backend: AIBackend, model: string): void;
  text?(cumulative: string): void;
  finish(result: AISendResult, ctx: EdJobContext): void | Promise<void>;
  failed?(error: unknown): void;
  cancelled?(): void;
  release?(): void;
};
function startAnswer(b: EdBuffer, req: AIRequest, dest: AnswerDestination) {
  const job = Ed.jobs.start({
    name: 'gptel', owner: b, kind: 'ai', quiet: true,
    placeholder: dest.position ? { buffer: b, position: dest.position } : undefined,
  }, async ctx => {
    const ctl = new AbortController();
    ctx.onCancel(() => ctl.abort());
    let backend = req.backend || String(L.get('gptel-backend')), size = 0;
    ctx.progress({ message: `${backend}: thinking` });
    const result = await send(req, {
      signal: ctl.signal,
      buffer: b,
      onStart(be, model) {
        ctx.throwIfCancelled();
        backend = be.name; size = 0;
        ctx.progress({ message: `${backend}: thinking` });
        dest.start?.(be, model);
        Ed.scheduleRender();
      },
      onText(text) {
        if (ctx.cancelled || !alive(b)) return;
        const delta = text.slice(size);
        size = text.length;
        if (delta) ctx.write(delta);
        ctx.progress({ message: `${backend}: writing` });
        dest.text?.(text);
        Ed.scheduleRender();
      },
    });
    ctx.throwIfCancelled();
    await dest.finish(result, ctx);
    return result;
  });
  void job.promise.then(() => dest.release?.(), e => {
    const cancelled = job.state === 'cancelled';
    try {
      if (cancelled) dest.cancelled?.();
      else dest.failed?.(e);
    } finally { dest.release?.(); }
    if (alive(b)) fail(e, cancelled);
  }).catch(Ed.reportError);
}
const alive = (b: EdBuffer) => E.buffers.includes(b);
/* A growing answer region [s, e) that follows the user's other edits through a temp marker. SET edits
   only the part that changed (a streamed delta is an insert at the end), so the edit log and undo
   history grow with the answer, not with its square. */
function region(b: EdBuffer, s: number, e?: number) {
  const start: EdTempMarker = { pos: s }, end: EdTempMarker = { pos: e === undefined ? s : e };
  b.temps.add(start); b.temps.add(end);
  return {
    get s() { return Math.min(start.pos, b.rope.length); }, get e() { return Math.min(Math.max(end.pos, start.pos), b.rope.length); },
    set(text: string) {
      const s0 = this.s, e0 = this.e, old = b.rope.slice(s0, e0);
      if (old !== text) {
        let p = 0, q = 0;
        if (text.startsWith(old)) p = old.length;
        else {
          const m = Math.min(old.length, text.length);
          while (p < m && old.charCodeAt(p) === text.charCodeAt(p)) p++;
          while (q < m - p && old.charCodeAt(old.length - 1 - q) === text.charCodeAt(text.length - 1 - q)) q++;
        }
        Ed.replaceText(b, s0 + p, e0 - q, text.slice(p, text.length - q));
      }
      start.pos = s0; end.pos = s0 + text.length; start.dead = end.dead = false;
    },
    reset(pos: number) { start.pos = end.pos = pos; start.dead = end.dead = false; },
    release() { b.temps.delete(start); b.temps.delete(end); },
  };
}
/* Whether point of B is still on the line where it is now: a person who goes elsewhere while an answer comes is not
   taken away from there when it ends. */
function waiting(b: EdBuffer) {
  const sent: EdTempMarker = { pos: b.pt };
  b.temps.add(sent);
  return { get here() { return bol(b.rope, b.pt) === bol(b.rope, sent.pos); }, release() { b.temps.delete(sent); } };
}
function fail(e: unknown, wasCancelled: boolean) {
  if (wasCancelled || e instanceof AIError && e.code === 'cancelled') Ed.message('gptel: aborted');
  else if (e instanceof AIError) Ed.message('gptel: ' + e.message);
  else Ed.reportError(e);
}
function describe(res: AISendResult) {
  const name = res.backend.name;
  const note = res.rounds ? ` (stopped after ${res.rounds} tool rounds)` : res.truncated ? ' (cut short)' : '';
  if (res.tried && res.tried.length) return `gptel: ${res.tried.map(t => t.split(':')[0]).join(', ')} did not answer (${res.tried[0].replace(/^[^:]*: /, '').slice(0, 80)}); ${name} answered${note}`;
  return `gptel: ${name} answered${note}`;
}
/* Every send edits B: a read-only buffer is refused before the request goes out, as Emacs refuses the edit. */
const busy = (b: EdBuffer) => { if (runningAnswers().some(job => job.owner === b)) signal('user-error', 'gptel: a request is already running in this buffer (C-c C-k aborts it)'); Ed.checkRO(b); };
function sendChat(b: EdBuffer) {
  busy(b);
  const upto = eol(b.rope, b.pt);
  const turns = parseChat(b.rope.slice(0, upto));
  if (!turns.length || turns[turns.length - 1].role !== 'user') signal('user-error', `gptel: nothing to send; type your prompt under "${USER_HEADING}"`);
  const preset = presetOfBuffer(b);
  const sys = systemFor(preset);
  const messages: AIMessage[] = sys ? [{ role: 'system', content: sys }, ...turns] : turns;
  startAnswer(b, buildRequest(preset, messages), chatDestination(b));
}
function chatDestination(b: EdBuffer): AnswerDestination {
  const person = waiting(b);
  let reg: AIRegion | null = null, last = '';
  const keepPartial = (text: string) => { if (alive(b) && reg && text) reg.set(chatMarkdown(text, true)); };
  return {
    position: () => reg?.e ?? b.rope.length,
    start(be, model) {
      last = '';
      const heading = `## Assistant — ${labelFor(be, model).replace(/[\r\n]/g, ' ')}\n\n`;
      if (!reg) {
        const len = b.rope.length, tail = len ? b.rope.slice(Math.max(0, len - 2)) : '\n\n';
        const pad = tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n';
        const fence = openFence(b.text);
        /* Keep point at the prompt so typing never goes onto the answer's last line. */
        const pt = b.pt; b.pt = len;
        Ed.insertText(b, (fence ? '\n' + fence + '\n\n' : pad) + heading);
        b.pt = pt;
        reg = region(b, b.rope.length);
      } else {
        const ls = bol(b.rope, Math.max(0, reg.s - 2));
        Ed.replaceText(b, ls, reg.e, heading); reg.reset(ls + heading.length);
      }
    },
    text(text) { last = text; reg!.set(chatMarkdown(text, false)); },
    finish(res) {
      reg!.set(chatMarkdown(res.text, true) || (res.rounds ? `[no answer: stopped after ${res.rounds} tool rounds]` : ''));
      resume.set(b, { why: describe(res), pt: person.here ? b.pt : null });
      Ed.deferCommand(() => Ed.runCommand(intern('gptel-resume')));
    },
    failed(e) { if (e instanceof AIError) keepPartial(e.text && reg?.e === reg?.s ? e.text : last); },
    cancelled() { keepPartial(last); },
    release() { person.release(); reg?.release(); },
  };
}
/* After an answer: a fresh prompt at the end, point there in insert state if it is still at PT, the file saved. */
const resume = new Map<EdBuffer, { why: string; pt: number | null }>();
CMD('gptel-resume', '', '', 'Continue a chat after its answer (used by gptel-send; not for M-x).', () => {
  const next = resume.entries().next();
  if (next.done) return false;
  const [b, { why, pt }] = next.value;
  resume.delete(b);
  if (!alive(b)) return false;
  const tail = b.rope.length ? b.rope.slice(Math.max(0, b.rope.length - 2)) : '\n\n';
  const from = b.pt, follow = from === pt;
  b.pt = b.rope.length;
  Ed.insertText(b, (tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n') + NEW_PROMPT);
  b.pt = follow ? b.rope.length : from;
  if (b.file) { Ed.Store.set(b.file, b.text, b.fileFormat); Ed.markSaved(b); }
  if (follow && b === cur() && !E.mini && E.evil && EC.stateOf(b) && EC.stateOf(b) !== 'insert') EC.enterInsert(b, 1, false);
  Ed.message(why);
  return false;
});

/* ---------- one-shot in any other buffer, and rewrites ---------- */
/* The active region (Evil visual selection or Emacs mark), deactivated, or null. */
function takeRegion(b: EdBuffer): [number, number] | null {
  if (E.evil && EC.stateOf(b) === 'visual') { const [s, e] = EC.visualBounds(b); EC.setState(b, 'normal'); return [s, e]; }
  if (b.markActive && b.mark !== null && b.mark !== b.pt) { b.markActive = false; return [Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)]; }
  return null;
}
const WORDISH = /[\p{L}\p{N}_.,;:!?'"-]/u;
function sendOneShot(b: EdBuffer) {
  busy(b);
  let prompt: string, at: number;
  const r = takeRegion(b);
  if (r) { prompt = b.rope.slice(r[0], r[1]); at = r[1]; }
  else {
    /* The prompt ends at the end of the word at point, as gptel--at-word-end does: under Evil's
       normal state the cursor character is after point and belongs to the prompt. */
    let end = b.pt;
    while (end < b.rope.length && WORDISH.test(b.rope.at(end)!)) end++;
    prompt = b.rope.slice(Math.max(0, end - 8000), end); at = end;
  }
  if (!prompt.trim()) signal('user-error', 'gptel: nothing to send');
  const preset = presetNamed(String(L.get('gptel-preset')));
  const sys = preset.system || '';
  const req = buildRequest(preset, sys ? [{ role: 'system', content: sys }, { role: 'user', content: prompt }] : [{ role: 'user', content: prompt }], { tools: [] });
  startAnswer(b, req, insertionDestination(b, at));
}
function insertionDestination(b: EdBuffer, at: number): AnswerDestination {
  const reg = region(b, at), person = waiting(b);
  const prefix = at > 0 && b.rope.at(at - 1) !== '\n' ? '\n' : '';
  const suffix = at < b.rope.length && b.rope.at(at) !== '\n' ? '\n' : ''; // the rest of the line goes below the answer
  return {
    position: () => reg.e - Math.min(suffix.length, reg.e - reg.s),
    start() { reg.set(''); },
    text(text) { reg.set(prefix + text + suffix); },
    finish(res) {
      const follow = person.here;
      reg.set(prefix + res.text + suffix); if (follow) b.pt = reg.e - suffix.length;
      Ed.message(describe(res));
    },
    release() { person.release(); reg.release(); },
  };
}
function checkRewriteTarget({ b, ver }: AIRewriteTarget) {
  if (!alive(b) || b.ver !== ver) signal('user-error', 'gptel: rewrite discarded because the buffer changed or was closed');
}
function sendRewrite(target: AIRewriteTarget, instruction: string) {
  checkRewriteTarget(target);
  const { b, s, e } = target;
  busy(b);
  const text = b.rope.slice(s, e);
  const preset = presetNamed(String(L.get('gptel-preset')));
  const req = buildRequest(preset, [
    { role: 'system', content: 'You rewrite text. Reply with only the rewritten text: no commentary, no quotes, no code fence.' },
    { role: 'user', content: `Instruction: ${instruction}\n\nText:\n${text}` }], { tools: [] });
  startAnswer(b, req, rewriteDestination(target, text));
}
/* One contiguous, exact replacement, shared by the standalone and attached review paths. */
Ed.aiRewriteDiff = (name, old, proposed, offset) => {
  const visible = (s: string) => s.replace(/[\\\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    c => c === '\\' ? '\\\\' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const lines = (prefix: string, text: string) => text ? prefix + visible(text).replace(/\n(?=[\s\S])/g, `\n${prefix}`)
    + (text.endsWith('\n') ? '' : '\n\\ No newline at end of selection\n') : '';
  return `--- Original: ${visible(name).replace(/\n/g, '\\n')}\n+++ Proposed\n@@ offset ${offset + 1} @@\n${lines('- ', old)}${lines('+ ', proposed)}`;
};
Ed.aiRewritePreview = (patch, name, review) => {
  const buffer = new Ed.Buffer(name ?? '*AI Rewrite Preview*');
  const visible = review ? patch.replace(/(?!\n)[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, ch => {
    const cp = ch.codePointAt(0)!;
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
  }) : patch;
  buffer.rope = new globalThis.Rope(visible);
  buffer.readOnly = true; buffer.mode = name ? 'special-mode' : 'diff-mode';
  const view = new Ed.Window(buffer), frame = E.frame ?? E.implicit, previous = frame.preview ?? null;
  // Display-only hard wraps make every continuation reachable with PgDn, even if a single logical
  // line spans several screens. Neither the approved proposal nor the rewrite diff is altered.
  if (review) {
    let cols = 0, starts = [0];
    view.previewLayout = width => {
      const nextCols = Math.max(1, Math.floor(width));
      if (nextCols === cols) return;
      cols = nextCols;
      const anchor = starts[buffer.rope.lineOf(view.start) - 1] ?? 0;
      let used = 0, offset = 0, begin = 0, index = 0;
      const lines: string[] = [], offsets = [0];
      for (const ch of visible) {
        if (ch === '\n') {
          lines.push(visible.slice(begin, offset));
          begin = ++offset; used = 0; offsets.push(begin);
          continue;
        }
        const w = Ed.display.charWidth(ch.codePointAt(0)!);
        if (used && used + w > cols) {
          lines.push(visible.slice(begin, offset));
          begin = offset; used = 0; offsets.push(begin);
        }
        used += w; offset += ch.length;
      }
      lines.push(visible.slice(begin));
      while (index + 1 < offsets.length && offsets[index + 1] <= anchor) index++;
      starts = offsets;
      buffer.rope = new globalThis.Rope(lines.join('\n'));
      view._lcache = view._mcache = null;
      view.pt = view.start = buffer.rope.lineStart(index + 1);
    };
  }
  const positions = Ed.windowList().map(w => [w, w.buffer, w.start, w._hs] as const);
  Ed.setWindowPreview(view);
  return {
    key(k: string) {
      if (k !== '<next>' && k !== '<prior>' && k !== 'C-v' && k !== 'M-v') return false;
      const line = buffer.rope.lineOf(view.start), step = Math.max(1, view.lastLine - line);
      view.pt = view.start = buffer.rope.lineStart(line + (k === '<next>' || k === 'C-v' ? step : -step));
      Ed.scheduleRender();
      return true;
    },
    close() {
      if (frame.preview !== view) return;
      Ed.withFrame(frame, () => Ed.setWindowPreview(previous));
      for (const [w, b, start, hs] of positions) if (w.buffer === b) { w.start = start; w._hs = hs; }
    },
  };
};
function applyRewrite({ b, s, e }: AIRewriteTarget, text: string, point: number) {
  Ed.checkRO(b);
  if (!b.shared) Ed.flushPendingUndo(b);
  const before = b.shared ? null : Ed.snap(b), pin = b.pin;
  if (before) b.pin = Math.min(pin, before.ver);
  try {
    Ed.editText(b, s, e - s, text); b.modified = true;
    b.pt = point; b.markActive = false;
    if (before) Ed.recordUndo(b, before, false);
  } finally { b.pin = pin; }
}
function rewriteDestination(target: AIRewriteTarget, original: string): AnswerDestination {
  const prompt: EdPromptCancel = { cancelled: false, onCancel: null };
  let dismiss: (() => void) | undefined;
  return {
    start() { checkRewriteTarget(target); },
    finish(res, ctx) {
      checkRewriteTarget(target);
      if (!res.complete || res.truncated || res.rounds || !res.text.trim()) throw new AIError('incomplete', 'rewrite discarded because the answer did not complete');
      /* Preserve the selection's own trailing whitespace, including a linewise selection's newline. */
      const body = res.text.trimEnd();
      const proposed = body + /\s*$/.exec(original)![0];
      if (proposed === original) { Ed.message('gptel: rewrite made no changes'); return; }
      const done = Promise.withResolvers<void>();
      ctx.progress({ message: 'gptel: awaiting rewrite review' });
      Ed.deferCommand(async () => {
        try {
          ctx.throwIfCancelled();
          checkRewriteTarget(target);
          const preview = Ed.aiRewritePreview(Ed.aiRewriteDiff(target.b.name, original, proposed, target.s));
          dismiss = () => { preview.close(); done.resolve(); };
          try {
            const answer = await Ed.readMini('Replace region with the proposed text? (y or n; PgUp/PgDn to review) ', '', null,
              { cancel: prompt, onKey: preview.key });
            ctx.throwIfCancelled();
            checkRewriteTarget(target);
            if (/^(?:y|yes)$/i.test(answer.trim())) {
              applyRewrite(target, proposed, target.s + body.length);
              Ed.message('gptel: region rewritten');
            } else Ed.message('gptel: rewrite discarded');
          } finally { preview.close(); }
          done.resolve();
        } catch (e) { done.reject(e); }
        finally { dismiss = undefined; }
      });
      dismiss = () => done.resolve();
      return done.promise;
    },
    cancelled() {
      prompt.cancelled = true;
      prompt.onCancel?.();
      dismiss?.();
    },
  };
}

/* ---------- primitives of the plain chat and gptel commands (scm/ai-commands.scm; gptel-send and gptel-abort
   in scm/ai.scm) ----------
   The host keeps the model request, the chat owner's calls, the note store and the keys. Scheme gets chat VIEW
   handles bound to the frame that listed them, out of one listing of at most 1024 taken at once, labels of at most
   256 units with controls blanked, at most 64 records a page, and every topic, name, file and instruction it passes
   is bounded before anything is asked. */
async function visitGptelNote(name: string, initial: string) {
  if (!Ed.sync?.started) {
    if (Ed.Store.get(name) === null) saveNewChatFile(name, initial);
    return Ed.visit(name);
  }
  const b = await Ed.visit(name);
  if (b && b.shared && !b.rope.length) {
    Ed.replaceText(b, 0, 0, initial);
    await Ed.hooks.saveShared?.(b);
  }
  return b;
}
type ChatFile = [path: string, title: string];
async function chatFiles(): Promise<ChatFile[]> {
  if (Ed.sync?.started) return await chatRpc('gptel-note-files') as ChatFile[];
  return Ed.Store.list().filter(n => n.startsWith(chatDir()) && n !== memoryFile() && MARKDOWN_FILE.test(n)).sort().reverse().map(n =>
    [n, /^# (.+)$/m.exec((Ed.Store.get(n) || '').slice(0, 2000))?.[1].trim() || n]);
}
/* The owning editor keeps the session log, independently of draft files. */
function requireChatOwner() {
  if (!Ed.sync?.started && !Ed.hooks.localAi)
    return signal('user-error', 'Plain AI chat is unavailable in this view. Open it in Edwin or an attached frame.');
  if (Ed.sync?.started && Ed.sync.state !== 'online')
    return signal('user-error', 'The attached editor is disconnected; reconnect to continue this chat.');
}
async function chatRpc(cmd: string, args: unknown[] = []): Promise<unknown> {
  requireChatOwner();
  const local = !Ed.sync?.started && Ed.hooks.localAi;
  const result = await (local ? local.call(cmd, args) : Ed.sync.call({ cmd, args }));
  if (result.error) return signal('user-error', result.error.report);
  return result.value;
}
const block = Ed.blockingEditorPrimitive, MOST = 64;
const here = () => E.frame ?? E.implicit;
const frameLive = (f: object) => f === E.implicit || E.frames.includes(f as EdFrame);
const label = (x: unknown) => Ed.display.cut(String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' '), 256);
const bounded = (x: SchemeValue, most: number, what: string) => {
  const s = str(x); return s.length && s.length <= most ? s : signal('user-error', `${what} must be 1 to ${most} characters`) as never;
};
const count = (x: SchemeValue) => (Number.isInteger(x) && (x as number) >= 0 ? x as number : signal('wrong-type-argument', 'Expected a non-negative integer', x) as never);
/* Signals when the command's frame no longer has the keyboard; a later await in it must not act elsewhere. */
function inFrame() {
  const frame = here();
  return Object.assign(() => { if (here() !== frame || !frameLive(frame)) signal('user-error', 'The frame changed; nothing more was done'); }, { frame });
}
/* WINDOW must be the selected window before anything is asked of the owner. */
const selected = (w: SchemeValue) => { if (E.sel !== w) signal('user-error', 'A chat view is shown only in the selected window; this is a window that is not selected'); };
interface ChatView { frame: object; id: string; __print(): string }
const chatViews = new WeakSet<object>();
function viewOf(x: SchemeValue): string {
  if (!chatViews.has(x as object)) return signal('wrong-type-argument', 'Expected an AI chat view handle', x) as never;
  const h = x as unknown as ChatView;
  if (h.frame !== here() || !frameLive(h.frame)) return signal('user-error', 'This AI chat view handle belongs to another frame') as never;
  return h.id;
}
D('%ai-chat-ready', '', 'Signal, telling which, when no editor owner keeps plain chats here or it is disconnected; else #t.', () => { requireChatOwner(); return true; });
interface ChatListing { frame: object; records: [ChatView, string][]; __print(): string }
const chatListings = new WeakSet<object>();
block('%ai-chat-listing', '', 'The plain chats, newest first, taken from the owner once: a LISTING of at most 1024 for %ai-chat-views.', async () => {
  const check = inFrame(), ids = await chatRpc('ai-chat-view-list');
  check();
  const list = (Array.isArray(ids) ? ids : []).filter((id): id is string => typeof id === 'string' && id.startsWith('name:'));
  const records = [...new Set(list)].slice(0, 1024).map((id): [ChatView, string] => {
    const h: ChatView = { frame: here(), id, __print: () => '#<ai-chat-view>' }; chatViews.add(h);
    return [h, label(id.slice(5))];
  });
  const listing: ChatListing = { frame: here(), records, __print: () => '#<ai-chat-listing>' }; chatListings.add(listing);
  return listing as unknown as SchemeValue;
});
D('%ai-chat-views', 'LISTING FROM COUNT', 'Up to 64 records of LISTING from index FROM, each #(VIEW LABEL); empty past its end.', ([x, from, n]: SchemeValue[]) => {
  if (!chatListings.has(x as object)) return signal('wrong-type-argument', 'Expected an AI chat listing', x);
  const listing = x as unknown as ChatListing, start = count(from);
  if (listing.frame !== here()) return signal('user-error', 'This AI chat listing belongs to another frame');
  return listOf(listing.records.slice(start, start + Math.min(count(n), MOST)) as unknown as SchemeValue[]);
});
const showKinds: Record<string, [cmd: string, what: string]> = {
  new: ['ai-chat-new-view', 'A chat topic'], reopen: ['ai-chat-reopen-view', ''] };
block('%ai-chat-show', 'KIND ARG WINDOW', 'Open a plain chat view: KIND new with a topic, or reopen with a VIEW. Show it in WINDOW while it is still selected; returns the buffer, or #f when WINDOW is no longer selected.', async ([kind, arg, w]) => {
  const [cmd, what] = (kind instanceof Sym && Object.hasOwn(showKinds, kind.name) ? showKinds[kind.name] : signal('wrong-type-argument', 'Expected new or reopen', kind)) as [string, string];
  const value = what ? bounded(arg, 256, what) : viewOf(arg), check = inFrame();
  selected(w);
  const id = await chatRpc(cmd, [value]);
  if (typeof id !== 'string') return signal('user-error', 'Could not open the AI chat view');
  const made = what ? `AI chat ${label(id.slice(5))} was started but not shown` : `AI chat ${label(id.slice(5))} was not shown`;
  const where = (why: string) => `${made}: ${why}; M-x ai-chat-open reopens it`;
  if (here() !== check.frame || !frameLive(check.frame)) return signal('user-error', where('the frame changed'));
  const b = !Ed.sync?.started && Ed.hooks.localAi ? Ed.hooks.localAi.buffer(id) : await Ed.sync.open(id);
  if (here() !== check.frame || !frameLive(check.frame)) return signal('user-error', where('the frame changed'));
  if (!b || !alive(b)) return signal('user-error', 'Could not open the AI chat view');
  if (E.sel !== w) { Ed.message(where('another window was chosen')); return false; }
  Ed.setWindowBuffer(b, w as unknown as EdWindow); E.current = b; Ed.scheduleRender();
  return b as unknown as SchemeValue;
});
block('%ai-chat-export', 'BUFFER WINDOW', 'An editable Markdown copy of the plain chat BUFFER views, shown in WINDOW while it is still selected. Returns the copy.', async ([x, w]) => {
  const source = Ed.toBuffer(x), check = inFrame();
  selected(w);
  const text = await chatRpc('ai-chat-export-markdown', [source.shared ? source.id : `name:${source.name}`]); check();
  if (typeof text !== 'string') return signal('user-error', 'The editor owner gave no Markdown for this chat');
  const draft = Ed.getBufferCreate(L.call('generate-new-buffer-name', [`${source.name.slice(1, -1)}.md`]) as string);
  draft.mode = 'markdown-mode';
  draft.text = text;
  if (E.sel === w) Ed.setWindowBuffer(draft, w as unknown as EdWindow);
  else Ed.message(`The Markdown copy is in the buffer ${label(draft.name)}: another window was chosen`);
  return draft as unknown as SchemeValue;
});
const visitNote = async (visit: ReturnType<typeof Ed.visit> | ReturnType<typeof visitGptelNote>, check: () => void) => {
  const b = await visit; check();
  return b && alive(b) ? b as unknown as SchemeValue : false;
};
block('%gptel-visit-note', 'FILE', 'Visit the saved chat FILE (1 to 4096 characters). Returns the buffer or #f.', async ([f]) =>
  visitNote(Ed.visit(bounded(f, 4096, 'A chat file name')), inFrame()));
block('%gptel-new-chat', 'FILE TOPIC', 'Start the saved chat FILE (1 to 4096 characters) about TOPIC (one line, 1 to 256 characters) with its heading, date and assistant preset. Returns the buffer or #f.', async ([f, t]) => {
  const name = bounded(f, 4096, 'A chat file name'), topic = bounded(str(t).replace(/[\r\n]+/g, ' ').trim(), 256, 'A chat topic'), check = inFrame();
  if (!Ed.sync?.started) ensureMemory();
  return visitNote(visitGptelNote(name, `# ${topic}\n\ncreated:: ${today()}\ngptel-preset:: assistant\n\n#chat\n\n${NEW_PROMPT}`), check);
});
block('%gptel-visit-memory', '', 'Visit the assistant memory file, creating it when missing. Returns the buffer or #f.', async () =>
  visitNote(visitGptelNote(memoryFile(), MEMORY_HEADING), inFrame()));
block('%gptel-chat-files', '', 'Up to 1024 saved chats, newest first, each #(FILE TITLE), the title a label.', async () => {
  const check = inFrame(), files = await chatFiles(); check();
  return listOf((Array.isArray(files) ? files : []).filter(f => Array.isArray(f) && typeof f[0] === 'string').slice(0, 1024)
    .map(([n, title]) => [n, label(title)]));
});
D('%gptel-preset-description', 'NAME', 'The description of the preset NAME, a label.', ([n]: SchemeValue[]) => label(presetNamed(strOf(n) ?? str(n)).description));
D('%gptel-backend-announce', 'NAME', 'Report in the echo area, once the transport answers, whether the backend NAME is usable here.', ([n]: SchemeValue[]) => {
  const b = backendRef(n, 'gptel-backend-select'), transport = pageAdapters.get(b);
  if (transport) void Promise.resolve(transport.available()).then(ok => Ed.message(ok === true ? `gptel backend: ${b.name}` : `gptel backend: ${b.name} (${label(ok)})`)).then(Ed.scheduleRender);
  return false;
});
D('%gptel-page-send', '', 'Send the chat up to point (in a gptel buffer) or the region / text before point (elsewhere) of the current buffer, and insert the answer.', () => {
  requirePageAi();
  const b = cur();
  if (isChat(b)) sendChat(b);
  else sendOneShot(b);
  return false;
});
D('%gptel-page-abort', '', 'Abort the gptel request running in the current buffer, or else any running one. #f when none runs.', () => {
  const jobs = runningAnswers(), job = jobs.find(x => x.owner === cur()) || jobs[0];
  if (!job) return false;
  job.cancel(); return true;
});
const rewriteTargets = new WeakSet<object>();
D('%gptel-page-rewrite-target', '', 'Take the region of the current buffer as #(TARGET START END), deactivating it.', () => {
  requirePageAi();
  const b = cur(), ver = b.ver, r = takeRegion(b);
  if (!r) return signal('user-error', 'gptel-rewrite needs a region');
  const target: AIRewriteTarget = { b, ver, s: r[0], e: r[1] }; rewriteTargets.add(target);
  return [target as unknown as SchemeValue, r[0], r[1]];
});
D('%gptel-page-rewrite', 'TARGET START END INSTRUCTION', 'Ask the model to rewrite TARGET, or else START to END of the current buffer, per INSTRUCTION (1 to 4096 characters); the answer replaces it after review.', ([t, s, e, ins]: SchemeValue[]) => {
  requirePageAi();
  const instruction = bounded(ins, 4096, 'A rewrite instruction');
  if (t !== false) {
    if (!rewriteTargets.has(t as object)) return signal('wrong-type-argument', 'Expected a gptel rewrite target', t);
    sendRewrite(t as unknown as AIRewriteTarget, instruction); return false;
  }
  const b = cur(), start = count(s), end = count(e);
  if (start > end || end > b.rope.length) return signal('user-error', 'gptel-rewrite: no such region in this buffer');
  sendRewrite({ b, ver: b.ver, s: start, e: end }, instruction); return false;
});
/* The key is read with the echo area showing only asterisks; a paste is accepted as a whole. */
async function readSecret(prompt: string) {
  let s = '';
  /* Like read-passwd, keep the key out of keyboard macros, the . register and the repeat record:
     everything nextKey records while it is typed is dropped again. */
  const recs = [E.macro && E.macro.keys, E.ins && E.ins.keys, E.dotCand && E.dotCand.keys].filter(Array.isArray).map((a): [string[], number] => [a, a.length]);
  const asked = Ed.askKeys(), as = asked instanceof Promise ? await asked : asked;
  let shown: string | null = null;
  const hide = () => { if (shown !== null && E.prompt === shown) E.prompt = null; shown = null; };
  try {
    for (;;) {
      shown = E.prompt = prompt + '*'.repeat(s.length);
      const k = await Ed.nextKey({ as, hide });
      if (k === 'C-g' || k === 'ESC') Ed.quietQuit();
      if (k === 'RET') return s;
      if (k === 'DEL' || k === 'C-h') { s = s.slice(0, -1); continue; }
      if (k === '<cmd:system-clipboard-yank>' || (k === 'C-y' && E.frame?.backend?.clipboard)) {
        s += await Ed.display.readClipboard('clipboard') ?? '';
        continue;
      }
      if (k === '<cmd:clipboard-yank>' || k === 'C-y') { s += E.pasteText || ''; continue; }
      const ch = Ed.keyChar(k);
      if (ch && ch !== '\n' && ch !== '\t') s += ch;
    }
  } finally { hide(); for (const [a, n] of recs) if (a.length > n) a.length = n; }
}
Ed.readSecret = readSecret;
const keyEntry = {};
CMD('gptel-set-api-key', async () => {
  const unavailable = httpUnavailable(false);
  if (unavailable) return signal('user-error', Ed.sync?.started
    ? 'Browser backend keys are unavailable here. Configure credentials on edwind (see docs/ai-backends.md).'
    : unavailable);
  const available = [...backends.values()].filter(b => pageAdapters.get(b)?.storedKey);
  if (!available.length) return signal('user-error', "Register a browser HTTP backend with :key 'store' before storing a key (see docs/ai-backends.md)");
  const d = String(L.get('gptel-backend'));
  const n = (await Ed.readMini(`API key for backend (default ${d}): `, '', () => available.map(b => b.name), {
    kind: 'gptel-backend', def: d, annotate: x => {
      const b = available.find(b => b.name === x);
      return b && getKey(b) ? 'key stored' : 'no key';
    },
  })).trim() || d;
  const b = backends.get(n);
  if (!b || !pageAdapters.get(b)?.storedKey) return signal('user-error', 'Select a standalone HTTP backend using stored credentials');
  const u = httpEndpoint(b.endpoint);
  if (u.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))
    return signal('user-error', 'Stored credentials require HTTPS or a loopback address');
  const key = (await readSecret(`Key for ${n} at ${u.origin} (RET to finish, empty clears): `)).trim();
  if (backends.get(n) !== b) return signal('user-error', 'Backend changed; key was not stored');
  if (/[^\x21-\x7e]/.test(key)) return signal('user-error', 'API key contains invalid header characters');
  setKey(b, key);
  Ed.message(key ? `gptel: key stored for ${n}` : `gptel: key cleared for ${n}`);
  return [keyEntry];
}, '&rest unused', 'Interactively store the key for this backend and exact origin outside the file store.', ([entry]: SchemeValue[]) => {
  if (entry !== keyEntry) return signal('user-error', 'Use M-x gptel-set-api-key to enter a key interactively');
  return false;
});
/* ---------- gptel's compatibility constructors ---------- */
function keywordArgs(args: SchemeValue[], who: string) {
  const o: Record<string, SchemeValue> = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i];
    if (!(k instanceof Sym) || k.name[0] !== ':') return signal('wrong-type-argument', `${who}: expected a keyword, got`, k);
    if (i + 1 === args.length) return signal('wrong-number-of-arguments', `${who}: ${k.name} needs a value`);
    o[k.name.slice(1)] = args[i + 1];
  }
  return o;
}
function stringAlist(v: SchemeValue, headers = false) {
  const o: Record<string, string> = Object.create(null);
  if (v === undefined || v === false) return o;
  for (const p of arr(v)) {
    if (!(p instanceof L.Pair)) return signal('wrong-type-argument', 'expected an alist');
    const name = strOf(p.car);
    if (headers && (!name || /(?:authorization|cookie|credential|secret|token|api[-_]?key|(?:^|[-_])key(?:$|[-_])|^host$)/i.test(name)))
      return signal('user-error', 'Credential and host headers cannot be configured from Scheme');
    o[name ?? str(p.car)] = String(p.cdr instanceof L.Pair ? p.cdr.car : p.cdr);
  }
  return o;
}
function legacyBackend(name: string, adapter: string, endpoint: string, o: Record<string, SchemeValue>, defaultModels: string[] = []) {
  const tiers = stringAlist(o.tiers);
  const models = o.models === undefined || o.models === false ? defaultModels : arr(o.models).map(x => strOf(x) ?? str(x));
  const listed = models.length ? models : Object.values(tiers);
  const b = new Backend(name, adapter, endpoint, tiers.default ?? listed[0] ?? false,
    backendHost.credential(o.key ?? false, true), o['file-rules'] === undefined ? NIL : rulesOf(o['file-rules']), listed, tiers);
  register(b, { key: o.key instanceof Sym ? o.key.name : o.key ?? (adapter === 'openai-chat' || adapter === 'anthropic' ? 'store' : false), headers: stringAlist(o.headers, true), stream: o.stream !== false });
  return backendHost === pageBackendHost ? name : b;
}
function legacyHttp(adapter: EdAIHttpAdapter, name: SchemeValue, args: SchemeValue[]) {
  const o = keywordArgs(args, adapter === 'openai-chat' ? 'gptel-make-openai' : 'gptel-make-anthropic');
  const defaults = httpDefaults[adapter], page = backendHost === pageBackendHost;
  for (const k of ['host', 'protocol', 'url', 'endpoint']) {
    if (Object.hasOwn(o, k) && !strOf(o[k])) return signal('user-error', 'AI backend URL options must be nonempty strings or symbols');
  }
  const host = strOf(o.host), protocol = strOf(o.protocol), url = strOf(o.url);
  if ((url && (host || protocol || o.endpoint)) || (protocol && !/^https?$/.test(protocol)) || (protocol && host?.includes('://')))
    return signal('user-error', 'AI backend URL options specify conflicting recipients');
  if (!page && adapter === 'openai-chat' && !host && !url)
    return signal('user-error', 'gptel-make-openai: an openai backend needs :host or :url');
  const base = host && /^https?:\/\//i.test(host) ? host : host ? `${protocol || 'https'}://${host}`
    : protocol ? defaults.base.replace(/^https/, protocol) : defaults.base;
  const path = strOf(o.endpoint) || defaults.path;
  let endpoint = url;
  if (!endpoint) {
    // edwind historically resolved an absolute path to the origin; the page appended it to :host.
    const appended = endpointFor(adapter, base, path);
    httpEndpoint(appended);
    endpoint = page ? appended : path.startsWith('/') ? httpEndpoint(base).origin + path : appended;
  }
  const models = page && adapter === 'anthropic' ? ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] : [];
  return legacyBackend(strOf(name) ?? str(name), adapter, endpoint, o, models);
}
function legacyClaude(args: SchemeValue[]) {
  const o = keywordArgs(args, 'gptel-make-claude');
  return legacyBackend(strOf(o.name) || 'Claude', 'artifact-sample', 'sample', o, ['default', 'quick', 'complex']);
}
D('gptel-make-claude', '&rest PLIST', 'Register the artifact sample backend. :name defaults to \"Claude\".', legacyClaude);
D('gptel-make-openai', 'NAME &rest PLIST', 'Register an OpenAI-compatible backend: :url or :host :protocol :endpoint, :key :models :tiers :stream :headers.', ([n, ...a]: SchemeValue[]) => legacyHttp('openai-chat', n, a));
D('gptel-make-anthropic', 'NAME &rest PLIST', 'Register an Anthropic Messages backend: same options as gptel-make-openai.', ([n, ...a]: SchemeValue[]) => legacyHttp('anthropic', n, a));
D('gptel-make-mcp', 'NAME &rest PLIST', 'Register an artifact connector backend: :server :tool :models.', ([n, ...a]: SchemeValue[]) => {
  const o = keywordArgs(a, 'gptel-make-mcp'), server = strOf(o.server);
  if (!server) return signal('user-error', 'gptel-make-mcp needs :server');
  return legacyBackend(str(n), 'artifact-mcp', `${server}/${strOf(o.tool) || 'chat'}`, o);
});
if (!daemonImage && Ed.host.kind !== 'native') legacyClaude([]);
function plist(args: SchemeValue[], who: string) {
  const o: Record<string, SchemeValue> = {};
  for (const [k, value] of Object.entries(keywordArgs(args, who))) {
    let v = value;
    if (v instanceof Sym) v = v.name;
    else if (v === NIL || v instanceof L.Pair) v = arr(v).map(x => x instanceof Sym ? x.name : x);
    o[k.replace(/-([a-z])/g, (m, c) => c.toUpperCase())] = v;
  }
  return o;
}
D('gptel-make-preset', 'NAME &rest PLIST', 'Define a preset: :description :system :backend :model :model-tier :temperature :max-tokens :tools :memory.', ([n, ...a]: SchemeValue[]) => {
  const name = n instanceof Sym ? n.name : str(n);
  const o = plist(a, 'gptel-make-preset') as AIPresetPlist;
  presets[name] = { name, description: o.description || '', system: o.system || '', backend: o.backend || null, model: o.model || null, modelTier: o.modelTier || 'default',
    temperature: typeof o.temperature === 'number' ? o.temperature : undefined, maxTokens: typeof o.maxTokens === 'number' ? o.maxTokens : undefined,
    tools: Array.isArray(o.tools) ? o.tools.map(String) : [], memory: truthy(o.memory) && o.memory !== NIL && o.memory !== undefined };
  return intern(name);
});
D('gptel-presets', '', 'Names of the defined presets.', () => listOf(Object.keys(presets)));
D('gptel-chat-buffer?', '&optional BUFFER NOTES-ROOT', '#t when BUFFER is a GPTel chat buffer.', ([b, root]: SchemeValue[]) =>
  isChat(b === undefined ? cur() : Ed.toBuffer(b), typeof root === 'string' ? root : undefined));

globalThis.EdAI = { presets, get tools() {
  const tools = { ...TOOLS };
  if (!modelSchemeEnabled()) delete tools.eval_scheme;
  return tools;
}, AIError, send, buildRequest, parseChat, isChat, mcpManifest, grepFiles, memoryText, SANDBOX };
})();
