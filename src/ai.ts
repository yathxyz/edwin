/* gptel for Edwin: chat with a language model from an Org buffer, one-shot answers and rewrites in
   any buffer, through a provider-agnostic backend layer. The first backend is the artifact's Claude
   'sample' capability; OpenAI-compatible servers (OpenRouter, xAI, Groq, Mistral, Ollama, llama.cpp),
   the Anthropic Messages API and a Claude connector reached through the artifact's 'mcp' capability
   are the others. Every backend takes one neutral request shape and runs the whole tool loop inside,
   so the chat code never sees provider details. The Scheme API is documented at the top of ai.scm. */
(function () {
'use strict';
/* the neutral request every backend takes, and what it answers */
type AIMessage = { role: 'system' | 'user' | 'assistant'; content: string };
type AIToolCtx = { signal?: AbortSignal };
/* a page tool: INPUT is the model's JSON object */
type AITool = { name: string; description: string; inputSchema: object; execute: (input: Record<string, unknown>, ctx?: AIToolCtx) => unknown };
type AIRequest = {
  messages: AIMessage[]; tools: AITool[]; modelTier: string; backend: string | null; presetBackend: string | null; presetModel: string | null; maxRounds: number;
  temperature?: number; maxTokens?: number; effort?: string; model?: string;
};
/* the request a backend streams: send has chosen the model */
type AIStreamRequest = AIRequest & { model: string };
type AIStreamOpts = { onText: (text: string) => void; onToolDispatch: () => void; signal?: AbortSignal };
type AIResult = { text: string; complete: boolean; truncated?: boolean; tier?: string; usage?: unknown; rounds?: number };
type AISendResult = AIResult & { backend: AIBackend; model: string; tried: string[] };
/* true, or why the backend cannot answer here */
type AIAvail = true | string;
type AIBackend = EdAIBackend;
type AIPageAdapter = {
  _avail?: AIAvail | Promise<AIAvail>;
  available(): AIAvail | Promise<AIAvail>;
  stream(req: AIStreamRequest, o: AIStreamOpts): Promise<AIResult>;
};
type AIHttpOptions = { key: unknown; streamOn: boolean; headers: Record<string, string> };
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
type AIChatTurn = { role: 'user' | 'assistant'; label?: string; lines: string[] };
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, EC = globalThis.EvilCore;
// Native Edwin also uses the generator evaluator for live Scheme, but owns its page-style adapters.
const daemonImage = Ed.host.kind === 'node' && globalThis.SCHEME_MODE === 'gen';
const { intern, signal, truthy, listOf, arr, NIL, Sym } = L;
const { D, CMD } = L;
const cur = () => E.current;
const { bol, eol } = Ed;
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const KEY_PFX = 'gptel/keys/';          // where older versions kept keys, as files (migrated at load)
const SECRET_PFX = 'lmacs:secret:gptel/'; // storage prefix outside the file namespace
const SANDBOX = 'blocked by the artifact sandbox: run Edwin from your own host, or use an mcp backend';

L.defvar('gptel-backend', 'Claude', 'Name of the backend gptel-send uses (see gptel-backends).');
L.defvar('gptel-model', false, 'Model for gptel-backend, or #f for the preset’s choice. A tier name (quick, default, complex) is accepted for Claude.');
L.defvar('gptel-fallback-backends', NIL, 'Backend names tried in order when the current one is exhausted (rate limited, out of usage) or unavailable (down, overloaded, not usable in this view).');
L.defvar('gptel-preset', 'default', 'Name of the active preset (see gptel-presets).');
L.defvar('gptel-effort', false, 'Thinking effort for Claude backends: "low", "medium", "high" or #f.');
L.defvar('gptel-system-prompt', 'Short, direct answers. Skip extra context unless it changes correctness.', 'The default system prompt.');
L.defvar('gptel-chat-directory', 'roam/chats/', 'Prefix of the files gptel chats are saved in.');
L.defvar('gptel-memory-file', 'roam/chats/memory.org', 'Long-term notes sent as context with every assistant request.');
L.defvar('gptel-max-rounds', 8, 'Most tool rounds one request may make.');

/* ---------- backend data and registry, shared with edwind ---------- */
const httpDefaults = Object.freeze({
  'openai-chat': Object.freeze({ base: 'https://api.openai.com', path: '/v1/chat/completions' }),
  anthropic: Object.freeze({ base: 'https://api.anthropic.com', path: '/v1/messages' }),
});
function endpointFor(adapter: EdAIHttpAdapter, base: string = httpDefaults[adapter].base, path: string = httpDefaults[adapter].path) {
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
    if (/^[a-z][a-z\d+.-]*:\/\/[^/?#]*@/i.test(endpoint)) signal('user-error', 'ai-backend: credentials do not belong in endpoint URLs');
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
  useHost: host => { backendHost = host; },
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
  return new AIError(exhausted ? 'rate_limited' : 'http', `HTTP ${status} from ${hostOf(url)}: ${msg}${hint}`, { exhausted, status, transient: status >= 500 || status === 408 });
}
const hostOf = (url: string) => { try { return new URL(url).host; } catch (e) { return url; } };
/* An error event inside a stream: overloaded or server-side errors are transient. */
const streamError = (name: string, err: AIErrorBody | null | undefined) => new AIError('http', `${name}: ${err && err.message || (err ? JSON.stringify(err) : 'error')}`, { transient: /overload|server|api_error|unavailable|timeout/i.test(String(err && (err.type || err.code) || '')) });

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
function getKey(name: string) {
  try { const v = Ed.host.storage.get(SECRET_PFX + name); if (v !== null) return v; } catch (e) { /* no storage */ }
  return secretMem.has(name) ? secretMem.get(name) : null;
}
function setKey(name: string, key: string | null | undefined) {
  if (key) { secretMem.set(name, key); try { Ed.host.storage.set(SECRET_PFX + name, key); } catch (e) { /* memory only */ } }
  else { secretMem.delete(name); try { Ed.host.storage.remove(SECRET_PFX + name); } catch (e) { /* memory only */ } }
}
/* Move keys saved as gptel/keys/<backend> files by older versions out of the file Store. */
function migrateKeys() {
  if (Ed.host.files) return;   // a file system never held them
  for (const n of Ed.Store.list()) if (n.startsWith(KEY_PFX)) { const v = Ed.Store.get(n); if (v && !getKey(n.slice(KEY_PFX.length))) setKey(n.slice(KEY_PFX.length), v); Ed.Store.del(n); }
}
if (!daemonImage) {
  try { migrateKeys(); } catch (e) { console.error(e); }
}
/* :key may be a string, a procedure returning a string, or 'store (the stored key). Absent means stored. */
function keyOf(name: string, k: unknown) {
  if (k === false) return null;
  if (typeof k === 'function') { const v = L.apply(k as SchemeProcedure, []); return typeof v === 'string' && v ? v : null; }
  if (typeof k === 'string' && k !== 'store') return k;
  return getKey(name);
}

/* ---------- helpers shared by the HTTP backends ---------- */
const joinRounds = (a: string, b: string) => a && b ? a + '\n\n' + b : a || b;
async function doFetch(b: AIPageAdapter, url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal | undefined) {
  let resp: Response;
  try { resp = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal, mode: 'cors' }); }
  catch (e) {
    if (isAbort(e)) throw cancelled();
    if (hasClaude() || cspBlocked.has(hostOf(url))) { b._avail = SANDBOX; throw new AIError('blocked', SANDBOX); }
    throw new AIError('network', `cannot reach ${hostOf(url)}: ${e.message}`, { transient: true });
  }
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
async function runTool(tools: AITool[] | undefined, name: string | undefined, input: unknown, { signal, onToolDispatch }: AIStreamOpts) {
  const t = (tools || []).find(x => x.name === name);
  if (!t) return `Error: unknown tool ${name}`;
  if (typeof input === 'string') input = input.trim() ? parseJSON(input) : {};
  if (!input || typeof input !== 'object') return 'Error: tool input is not a JSON object';
  try {
    onToolDispatch();
    const r = await t.execute(input as Record<string, unknown>, { signal });
    const s = typeof r === 'string' ? r : JSON.stringify(r === undefined ? null : r);
    return s.length > 32000 ? s.slice(0, 32000) + '\n[truncated]' : s;
  } catch (e) { return 'Error: ' + (e && e.message || String(e)); }
}
/* Probe the endpoint once per session: any HTTP answer means reachable; a TypeError inside the
   artifact means the page's CSP refused the host. Outside the artifact a failed probe does not block
   (CORS on HEAD differs from POST at some providers): the real request reports its own error. */
function probeAvailable(b: AIPageAdapter, url: string) {
  if (b._avail !== undefined) return b._avail;
  if (cspBlocked.has(hostOf(url))) return (b._avail = SANDBOX);
  b._avail = (async (): Promise<AIAvail> => {
    try { await fetch(url, { method: 'HEAD', mode: 'cors', signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined }); return true; }
    catch (e) { if (hasClaude() || cspBlocked.has(hostOf(url))) return SANDBOX; return true; }
  })().then(v => (b._avail = v));
  return b._avail;
}

/* ---------- backends ---------- */

/* Sample codes that mean "not usable here or right now" (sample.d.ts): another backend may answer. */
const SAMPLE_TRANSIENT = new Set(['tools_unavailable', 'capability_disabled', 'capability_removed', 'not_declared', 'upstream_error']);
/* Claude through the artifact's sample capability: no system role, so instructions go in a leading
   user turn; page tools pass straight through; the tier comes from the preset or gptel-model. */
function makeClaude(): AIPageAdapter {
  return {
    async available() {
      if (!hasClaude()) return 'Claude is available in the published artifact only';
      if (!(await useCap('sample'))) return 'Claude sampling is not available in this view';
      return true;
    },
    async stream(req, { onText, onToolDispatch, signal }) {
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
        return t.execute(input, ctx);
      } }));
      try {
        const r = await sample(turns, opts);
        return { text: r.text, complete: !r.truncated, truncated: !!r.truncated, tier: r.modelTierApplied };
      } catch (e) {
        if (!e || e.code === undefined) throw e;
        if (e.code === 'cancelled') throw cancelled(e.text);
        const exhausted = e.code === 'rate_limited' || e.code === 'not_granted' || e.code === 'sampling_disabled';
        throw new AIError(e.code, `Claude: ${e.message || e.code}`, { exhausted, transient: SAMPLE_TRANSIENT.has(e.code), text: e.text });
      }
    },
  };
}

/* OpenAI chat completions over fetch, with SSE streaming and the function-calling loop. Also
   covers xAI, OpenRouter, Groq, Mistral, Ollama and llama.cpp. */
function makeOpenAI(b: AIBackend, { key, streamOn, headers: extra }: AIHttpOptions): AIPageAdapter {
  const url = b.endpoint;
  const transport: AIPageAdapter = {
    available() { return probeAvailable(transport, url); },
    async stream(req, opts) {
      const { onText, signal } = opts;
      const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
      const secret = keyOf(b.name, key);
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
          if (j.error) throw new AIError('http', `${b.name}: ${j.error.message || JSON.stringify(j.error)}`);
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
function makeAnthropic(b: AIBackend, { key, streamOn, headers: extra }: AIHttpOptions): AIPageAdapter {
  const url = b.endpoint;
  const transport: AIPageAdapter = {
    available() { return probeAvailable(transport, url); },
    async stream(req, opts) {
      const { onText, signal } = opts;
      const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true', ...extra };
      const secret = keyOf(b.name, key);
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
          if (j.type === 'error') throw new AIError('http', `${b.name}: ${j.error && j.error.message || 'error'}`);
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
      if (!hasClaude()) return 'Claude connectors are available in the published artifact only';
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
        if (!e || e.code === undefined) throw e;
        if (e.code === 'cancelled') throw cancelled();
        throw new AIError(e.code, `${b.name}: ${e.message || e.code}`);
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
    if (legacy || value === false) return false;  // legacy secrets only reach the page adapter
    return signal('wrong-type-argument', 'ai-backend: this owner accepts #f for credential');
  },
  bind(b, options) {
    if (pageAdapters.has(b)) return;
    const http = { key: options.key ?? false, streamOn: options.stream !== false, headers: options.headers ?? {} };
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
const TOOLS: Record<string, AITool> = {};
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
const confirms: { prompt: string; cancel: EdPromptCancel; settle(ok: boolean): void }[] = [];
function confirmInLoop(prompt: string, signal: AbortSignal | undefined) {
  if (signal?.aborted) return Promise.resolve(false);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  const c = { prompt, cancel, settle(ok: boolean) { signal?.removeEventListener('abort', abort); resolve(ok); } };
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
  try { ok = /^(?:y|yes)$/i.test((await Ed.readMini(c.prompt + ' (y or n) ', '', null, { cancel: c.cancel })).trim()); }
  finally { c.settle(ok && !c.cancel.cancelled); }
  return [];
}, '', 'Answer a pending tool confirmation (used by gptel tools; not for M-x).', () => false);
const bufNamed = (name: string) => E.buffers.find(b => b.name === name) || E.buffers.find(b => b.file === name);
defTool('list_buffers', 'List the open buffers: name, mode, size and file. Returns one line per buffer.', { type: 'object', properties: {} },
  () => E.buffers.filter(b => !b.minibuf).map(b => `${b.name}\t${b.mode}\t${b.rope.length} chars${b.file ? '\t' + b.file : ''}`).join('\n'));
defTool('read_buffer', 'Return the text of an open buffer by name (the first 30000 characters). Use list_buffers for the names.',
  { type: 'object', properties: { name: { type: 'string', description: 'Buffer name' } }, required: ['name'] },
  ({ name }) => { const b = bufNamed(String(name)); if (!b) throw new Error('no buffer named ' + name); const t = b.rope.slice(0, 30000); return b.rope.length > 30000 ? t + '\n[truncated]' : t; });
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
  async ({ regex, file }) => {
    try { new RegExp(String(regex)); } catch (e) { throw new Error('bad regex: ' + e.message); }
    const names = Ed.Store.list().filter(n => !file || n.includes(String(file)));
    const files = names.map((n): [string, string] => [n, Ed.Store.get(n) || '']);
    const args = { regex: String(regex), files, max: 200 };
    if (globalThis.EdPool && EdPool.ok && typeof EdPool.run === 'function') { try { return await EdPool.run<string>('gptel-grep', args); } catch (e) { /* fall through */ } }
    return grepFiles(args) || '(no matches)';
  });
defTool('eval_scheme', 'Evaluate Scheme code in the editor and return the printed result. The user confirms first.',
  { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] },
  async ({ code }, ctx) => {
    code = String(code);
    if (!(await confirmInLoop(`Run Scheme ${JSON.stringify(code)}?`, ctx && ctx.signal))) return 'The user declined.';
    if (aborted(ctx)) throw new Error('request aborted');
    try { return L.write(L.evalText(code as string)); } catch (e) { throw new Error(Ed.errorText(e)); }
  });
defTool('insert_text', 'Insert text at point in a buffer (the current one unless BUFFER is given). The user confirms first.',
  { type: 'object', properties: { text: { type: 'string' }, buffer: { type: 'string' } }, required: ['text'] },
  async ({ text, buffer }, ctx) => {
    const b = buffer ? bufNamed(String(buffer)) : cur();
    if (!b) throw new Error('no buffer named ' + buffer);
    if (!(await confirmInLoop(`Insert ${JSON.stringify(text)} into ${JSON.stringify(b.name)}?`, ctx && ctx.signal))) return 'The user declined.';
    if (aborted(ctx) || !alive(b)) throw new Error('request aborted');
    Ed.insertText(b, String(text)); Ed.render(); return 'Inserted.';
  });
defTool('write_file', 'Save CONTENT as the file NAME (replacing it). The user confirms first.',
  { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' } }, required: ['name', 'content'] },
  async ({ name, content }, ctx) => {
    if (!(await confirmInLoop(`Write ${JSON.stringify(content)} to ${JSON.stringify(name)}?`, ctx && ctx.signal))) return 'The user declined.';
    if (aborted(ctx)) throw new Error('request aborted');
    writeFile(String(name), String(content)); return 'Wrote ' + name;
  });
defTool('remember', 'Save one durable fact about the user or their preferences to long-term memory (memory.org), shown in future conversations.',
  { type: 'object', properties: { fact: { type: 'string', description: 'One self-contained sentence' } }, required: ['fact'] },
  async ({ fact }, ctx) => {
    const target = memoryFile(), text = String(fact).trim(), signal = ctx?.signal;
    if (!(await confirmInLoop(`Save ${JSON.stringify(text)} to ${JSON.stringify(target)}?`, signal))) return 'The user declined.';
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
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3) | 8).toString(16); }));
const memoryFile = () => String(L.get('gptel-memory-file'));
const chatDir = () => String(L.get('gptel-chat-directory'));
function ensureMemory(target = memoryFile()) {
  if (Ed.Store.get(target) === null) Ed.Store.set(target, `:PROPERTIES:\n:ID: ${uuid()}\n:END:\n#+title: Assistant memory\n#+filetags: :memory:\n\n`);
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
async function send(req: AIRequest, { onText, signal, onStart }: { onText: (t: string) => void; signal?: AbortSignal; onStart?: (b: AIBackend, model: string) => void }): Promise<AISendResult> {
  const primary = req.backend || String(L.get('gptel-backend'));
  const names = [primary, ...arr(L.get('gptel-fallback-backends')).map(x => x instanceof Sym ? x.name : String(x))].filter((n, i, a) => a.indexOf(n) === i);
  const tried: string[] = [];
  for (const name of names) {
    if (signal?.aborted) throw cancelled();
    const b = backends.get(name), transport = b && pageAdapters.get(b);
    if (!b || !transport) { tried.push(`${name}: no such backend on this frame`); continue; }
    let ok: unknown;
    try { ok = await transport.available(); } catch (e) { ok = e && e.message || String(e); }
    if (signal?.aborted) throw cancelled();
    if (ok !== true) { tried.push(`${name}: ${ok}`); continue; }
    if (name !== primary) {
      const scope = `${req.messages.length} message${req.messages.length === 1 ? '' : 's'} and ${req.tools.length} tool spec${req.tools.length === 1 ? '' : 's'}`;
      const recipient = b.endpoint.split(/[?#]/, 1)[0];
      if (!await confirmInLoop(`Send the same ${scope} to ${JSON.stringify(b.name)} (${JSON.stringify(recipient)}) instead?`, signal)) {
        tried.push(`${name}: fallback declined`); continue;
      }
      if (signal?.aborted) throw cancelled();
      if (backends.get(name) !== b) throw new AIError('unavailable', 'Fallback backend changed during approval');
    }
    const r = { ...req, model: modelFor(b, req) };
    if (onStart) onStart(b, r.model);
    let committed = false;
    try {
      const res = await transport.stream(r, {
        onText(t) { if (t) committed = true; onText(t); },
        onToolDispatch() { committed = true; },
        signal,
      });
      return { ...res, backend: b, model: r.model, tried };
    } catch (e) {
      if (!(e instanceof AIError)) e = new AIError('error', `${name}: ${e && e.message || e}`);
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
  for (const n of preset.tools || []) { const t = TOOLS[n]; if (t) req.tools.push(t); }
  return Object.assign(req, opts || {});
}
function systemFor(preset: AIPreset) {
  let s = preset.system || '';
  if (preset.memory) s = (s ? s + '\n\n' : '') + 'Long-term memory about the user (memory.org):\n' + memoryText();
  return s;
}

/* ---------- chat buffers: Org, * prompts and ** answers ---------- */
const isChat = (b: EdBuffer | null | undefined) => !!b && (b.gptel === true || b.name === '*gptel*' || (!!b.file && b.file.startsWith(chatDir()) && b.file !== memoryFile()));
/* An answer heading is one sendChat writes: "** Claude" or "** <backend> <model>". Any other "** "
   line is an ordinary subheading and belongs to the turn it is in. */
function isAnswerLabel(label: string, names: Iterable<string>) {
  if (label === 'Claude') return true;
  for (const n of names) if (label === n || label.startsWith(n + ' ')) return true;
  return false;
}
/* The closing line of the block LINE opens (#+begin_x or a markdown fence), or null. */
function blockEnd(line: string) {
  let m = /^\s*#\+begin_(\S+)/i.exec(line);
  if (m) return new RegExp('^\\s*#\\+end_' + m[1].replace(/[^\w-]/g, '') + '\\b', 'i');
  m = /^\s*(`{3,}|~{3,})/.exec(line);
  return m ? new RegExp('^\\s*' + (m[1][0] === '`' ? '`' : '~') + '{' + m[1].length + ',}\\s*$') : null;
}
/* Keep an answer from adding Org headings, as gptel's markdown conversion does: a "* item" bullet at
   column 0 becomes "- item", and a line starting with * inside a block gets Org's comma escape. With
   FINAL, a block the answer left open is closed, so it cannot swallow the next prompt. */
function orgSafe(text: string, final?: boolean) {
  if (!/(^|\n)(\*|\s*```|\s*~~~|\s*#\+begin_)/i.test(text)) return text;
  let end: RegExp | null = null, close = '';
  const out = text.split('\n').map(line => {
    if (end) { if (end.test(line)) { end = null; return line; } return line[0] === '*' ? ',' + line : line; }
    if ((end = blockEnd(line))) { const m = /^\s*#\+begin_(\S+)/i.exec(line); close = m ? '#+end_' + m[1] : /^\s*([`~]+)/.exec(line)![1]; return line; }
    return /^\*+( |$)/.test(line) ? line.replace(/^\*+ ?/, '- ') : line;
  }).join('\n');
  return final && end ? out + (out.endsWith('\n') ? '' : '\n') + close : out;
}
function parseChat(text: string, names: Iterable<string> = backends.keys()) {
  // Materialize iterators: each answer line is checked against the complete catalog.
  const labels = [...names];
  const turns: AIChatTurn[] = [];
  let t: AIChatTurn | null = null, drawer = false, block: RegExp | null = null;
  for (const line of text.split('\n')) {
    if (block) { if (block.test(line)) block = null; if (t) t.lines.push(line.replace(/^,(?=\*|#\+)/, '')); continue; }
    if (line.startsWith('* ') || line === '*') { t = { role: 'user', lines: [line.slice(2)] }; turns.push(t); drawer = false; }
    else if ((line.startsWith('** ') || line === '**') && isAnswerLabel(line.slice(3).trim(), labels)) { t = { role: 'assistant', label: line.slice(3), lines: [] }; turns.push(t); drawer = false; }
    else if (!t) continue;
    else if (/^:PROPERTIES:\s*$/.test(line)) drawer = true;
    else if (drawer) { if (/^:END:\s*$/.test(line)) drawer = false; }
    else { t.lines.push(line); block = blockEnd(line); }
  }
  return turns.map(x => ({ role: x.role, content: x.lines.join('\n').trim() })).filter(x => x.content);
}
Ed.parseGptelOrgChat = parseChat;
function presetOfBuffer(b: EdBuffer) {
  const head = b.rope.slice(0, Math.min(b.rope.length, 2000));
  const m = /^:GPTEL_PRESET:\s*(\S+)/m.exec(head);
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
  if (!turns.length || turns[turns.length - 1].role !== 'user') signal('user-error', 'gptel: nothing to send; type your prompt under a "* " heading');
  const preset = presetOfBuffer(b);
  const sys = systemFor(preset);
  const messages: AIMessage[] = sys ? [{ role: 'system', content: sys }, ...turns] : turns;
  startAnswer(b, buildRequest(preset, messages), chatDestination(b));
}
function chatDestination(b: EdBuffer): AnswerDestination {
  let reg: AIRegion | null = null, last = '';
  const keepPartial = (text: string) => { if (alive(b) && reg && text) reg.set(orgSafe(text, true)); };
  return {
    position: () => reg?.e ?? b.rope.length,
    start(be, model) {
      last = '';
      const heading = `** ${labelFor(be, model)}\n`;
      if (!reg) {
        const len = b.rope.length, tail = len ? b.rope.slice(Math.max(0, len - 2)) : '\n\n';
        const pad = tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n';
        /* Keep the point at the prompt so typing never goes onto the answer's last line. */
        const pt = b.pt; b.pt = len; Ed.insertText(b, pad + heading); b.pt = pt;
        reg = region(b, b.rope.length);
      } else {
        const ls = bol(b.rope, Math.max(0, reg.s - 1));
        Ed.replaceText(b, ls, reg.e, heading); reg.reset(ls + heading.length);
      }
    },
    text(text) { last = text; reg!.set(orgSafe(text)); },
    finish(res) {
      reg!.set(orgSafe(res.text, true) || (res.rounds ? `[no answer: stopped after ${res.rounds} tool rounds]` : ''));
      resume.set(b, describe(res));
      Ed.deferCommand(() => Ed.runCommand(intern('gptel-resume')));
    },
    failed(e) { if (e instanceof AIError) keepPartial(e.text && reg?.e === reg?.s ? e.text : last); },
    cancelled() { keepPartial(last); },
    release() { reg?.release(); },
  };
}
/* After an answer: a fresh "* " heading at the end, point there in insert state, the file saved. */
const resume = new Map<EdBuffer, string>();
CMD('gptel-resume', '', '', 'Continue a chat after its answer (used by gptel-send; not for M-x).', () => {
  const next = resume.entries().next();
  if (next.done) return false;
  const [b, why] = next.value;
  resume.delete(b);
  if (!alive(b)) return false;
  const tail = b.rope.length ? b.rope.slice(Math.max(0, b.rope.length - 2)) : '\n\n';
  b.pt = b.rope.length;
  Ed.insertText(b, (tail.endsWith('\n\n') ? '' : tail.endsWith('\n') ? '\n' : '\n\n') + '* ');
  b.pt = b.rope.length;
  if (b.file) { Ed.Store.set(b.file, b.text, b.fileFormat); Ed.markSaved(b); }
  if (b === cur() && !E.mini && E.evil && EC.stateOf(b) && EC.stateOf(b) !== 'insert') EC.enterInsert(b, 1, false);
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
  const reg = region(b, at);
  const prefix = at > 0 && b.rope.at(at - 1) !== '\n' ? '\n' : '';
  const suffix = at < b.rope.length && b.rope.at(at) !== '\n' ? '\n' : ''; // the rest of the line goes below the answer
  return {
    position: () => reg.e - Math.min(suffix.length, reg.e - reg.s),
    start() { reg.set(''); },
    text(text) { reg.set(prefix + text + suffix); },
    finish(res) {
      reg.set(prefix + res.text + suffix); b.pt = reg.e - suffix.length;
      Ed.message(describe(res));
    },
    release: reg.release,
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
Ed.aiRewritePreview = (patch, name) => {
  const buffer = new Ed.Buffer(name ?? '*AI Rewrite Preview*');
  buffer.rope = new globalThis.Rope(patch);
  buffer.readOnly = true; buffer.mode = name ? 'special-mode' : 'diff-mode';
  const view = new Ed.Window(buffer), frame = E.frame ?? E.implicit, previous = frame.preview ?? null;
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

/* ---------- commands ---------- */
CMD('gptel-send', '', '', 'Send the chat up to point (in a gptel buffer) or the region / text before point (elsewhere) and insert the answer.', () => {
  const b = cur();
  if (isChat(b)) sendChat(b);
  else sendOneShot(b);
  return false;
});
CMD('gptel-abort', '', '', 'Abort the gptel request running in this buffer (or any running request).', () => {
  const jobs = runningAnswers(), job = jobs.find(x => x.owner === cur()) || jobs[0];
  if (!job) { Ed.message('gptel: nothing to abort'); return false; }
  job.cancel(); return false;
});
CMD('gptel', '', '', 'Open the *gptel* chat buffer (an Org buffer that is not file-backed).', () => {
  const b = Ed.getBufferCreate('*gptel*');
  b.mode = 'org-mode'; b.gptel = true;
  if (!b.rope.length) { b.text = '* '; b.modified = false; }
  Ed.setWindowBuffer(b); b.pt = b.rope.length;
  if (E.evil && EC.stateOf(b) && EC.stateOf(b) !== 'insert') EC.enterInsert(b, 1, false);
  return false;
});
const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'chat';
const stamp = () => { const d = new Date(), p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const orgNow = () => { const d = new Date(), p = (n: number) => String(n).padStart(2, '0'); return `[${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${p(d.getHours())}:${p(d.getMinutes())}]`; };
async function visitChat(name: string) {
  const b = await Ed.visit(name);
  if (b) b.mode = 'org-mode';
  return b;
}
CMD('gptel-chat', async () => [await Ed.readMini('Chat topic: ', '')], 'TOPIC', 'Start a saved assistant chat about TOPIC in roam/chats/.', async ([topic]: SchemeValue[]) => {
  topic = str(topic).trim(); if (!topic) signal('user-error', 'No topic given');
  ensureMemory();
  const name = `${chatDir()}${stamp()}-${slug(topic as string)}.org`;
  Ed.Store.set(name, `:PROPERTIES:\n:ID: ${uuid()}\n:GPTEL_PRESET: assistant\n:END:\n#+title: ${topic}\n#+created: ${orgNow()}\n#+filetags: :chat:\n\n* `);
  const b = await visitChat(name);
  if (!b) return false;
  b.pt = b.rope.length;
  if (E.evil && EC.stateOf(b) && EC.stateOf(b) !== 'insert') EC.enterInsert(b, 1, false);
  return b;
});
function chatFiles() { return Ed.Store.list().filter(n => n.startsWith(chatDir()) && n !== memoryFile() && n.endsWith('.org')).sort().reverse(); }
function chatTitle(n: string) { const m = /^#\+title:\s*(.*)$/mi.exec((Ed.Store.get(n) || '').slice(0, 2000)); return m ? m[1].trim() : n; }
CMD('gptel-chat-open', async () => {
  const files = chatFiles(); if (!files.length) signal('user-error', 'No saved chats yet (gptel-chat starts one)');
  const byTitle = new Map(files.map((n): [string, string] => [`${chatTitle(n)}  (${n.slice(chatDir().length)})`, n]));
  const pick = await Ed.readMini('Chat: ', '', () => [...byTitle.keys()], { require: true, kind: 'gptel-chat', keepOrder: true });
  return [byTitle.get(pick) || pick];
}, 'FILE', 'Open a saved chat by title.', ([n]: SchemeValue[]) => visitChat(str(n)));

/* The attached plain chat is backed by the daemon log; legacy gptel Org chats still open as files. */
async function chatRpc(cmd: string, args: unknown[] = []): Promise<unknown> {
  if (!Ed.sync?.started) return signal('user-error', 'Plain AI chat requires attached Edwin');
  const result = await Ed.sync.call({ cmd, args });
  if (result.error) return signal('user-error', result.error.report);
  return result.value;
}
async function openChatView(cmd: string, ...args: unknown[]) {
  const id = await chatRpc(cmd, args) as string;
  const b = await Ed.sync.open(id);
  if (!b) return signal('user-error', 'Could not open the AI chat view');
  Ed.setWindowBuffer(b); E.current = b; Ed.scheduleRender();
  return false;
}
CMD('ai-chat', async () => [await Ed.readMini('AI chat topic: ', '')], 'TOPIC',
  'Start a plain, log-backed chat in attached Edwin.', ([topic]: SchemeValue[]) => openChatView('ai-chat-new-view', str(topic)));
CMD('ai-chat-open', async () => {
  const ids = await chatRpc('ai-chat-view-list') as string[];
  if (!ids.length) signal('user-error', 'No AI chats; use M-x ai-chat or import one');
  const names = new Map(ids.map(id => [id.slice(5), id]));
  const name = await Ed.readMini('AI chat: ', '', () => [...names.keys()], { require: true, kind: 'ai-chat', keepOrder: true });
  return [names.get(name)];
}, 'NAME', 'Reopen a plain chat without changing its history.', ([id]: SchemeValue[]) => openChatView('ai-chat-reopen-view', str(id)));
CMD('ai-chat-import-org', async () => [await Ed.readMini('Extra Org answer label (optional): ', '')], 'LABEL',
  'Read the current Org chat into a new local session without altering the Org file.', ([label]: SchemeValue[]) =>
    openChatView('ai-chat-import-org-view', E.current.id, str(label)));
CMD('ai-chat-import-pi', async () => [await Ed.readMini('Saved pi session name: ', '')], 'NAME',
  'Read a saved edwind pi log into a new local session; it remains available to pi.', ([name]: SchemeValue[]) =>
    openChatView('ai-chat-import-pi-view', str(name)));
CMD('gptel-edit-memory', '', '', 'Visit the assistant memory file.', () => { ensureMemory(); return visitChat(memoryFile()); });
CMD('gptel-set-preset', async () => [await Ed.readMini('Preset: ', '', () => Object.keys(presets), { require: true, kind: 'gptel-preset', annotate: n => presets[n].description || '' })], 'NAME', 'Make NAME the active preset.', ([n]: SchemeValue[]) => {
  presetNamed(str(n)); L.set('gptel-preset', n); Ed.message(`gptel preset: ${n}`); return false;
});
const describeBackend = (n: string) => { const b = backends.get(n); return b ? `${b.adapter}${b.models.length ? '  ' + b.models.slice(0, 3).join(', ') + (b.models.length > 3 ? ', ...' : '') : ''}` : ''; };
CMD('gptel-backend-select', async () => [await Ed.readMini('Backend: ', '', () => arr(L.call('gptel-backends', [])).map(String), { require: true, kind: 'gptel-backend', annotate: describeBackend })], 'NAME', 'Use backend NAME for gptel requests.', ([n]: SchemeValue[]) => {
  const b = backendRef(n, 'gptel-backend-select');
  if (b.adapter === 'llama-infill') return signal('user-error', 'Use an inline completion controller for llama-infill');
  L.set('gptel-backend', b.name); L.set('gptel-model', false);
  const transport = pageAdapters.get(b);
  if (transport) void Promise.resolve(transport.available()).then(ok => Ed.message(ok === true ? `gptel backend: ${n}` : `gptel backend: ${n} (${ok})`)).then(Ed.scheduleRender);
  return false;
});
CMD('gptel-model-select', async () => {
  const b = backends.get(String(L.get('gptel-backend')));
  return [await Ed.readMini(`Model for ${b ? b.name : L.get('gptel-backend')}: `, '', () => b ? b.models.slice() : [], { kind: 'gptel-model' })];
}, 'NAME', 'Use model NAME with the current backend (free text allowed; empty resets to the preset’s choice).', ([n]: SchemeValue[]) => {
  n = str(n).trim(); L.set('gptel-model', n || false); Ed.message(n ? `gptel model: ${n}` : 'gptel model: preset default'); return false;
});
CMD('gptel-set-effort', async () => [await Ed.readMini('Effort (Claude): ', '', () => ['low', 'medium', 'high', 'none'], { require: true, kind: 'gptel-effort' })], 'LEVEL', 'Set the thinking effort for Claude backends.', ([n]: SchemeValue[]) => {
  L.set('gptel-effort', n === 'none' ? false : str(n)); Ed.message(`gptel effort: ${n}`); return false;
});
/* The key is read with the echo area showing only asterisks; a paste is accepted as a whole. */
async function readSecret(prompt: string) {
  let s = '';
  /* Like read-passwd, keep the key out of keyboard macros, the . register and the repeat record:
     everything nextKey records while it is typed is dropped again. */
  const recs = [E.macro && E.macro.keys, E.ins && E.ins.keys, E.dotCand && E.dotCand.keys].filter(Array.isArray).map((a): [string[], number] => [a, a.length]);
  try {
    for (;;) {
      E.prompt = prompt + '*'.repeat(s.length);
      const k = await Ed.nextKey();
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
  } finally { E.prompt = null; for (const [a, n] of recs) if (a.length > n) a.length = n; }
}
CMD('gptel-set-api-key', async () => {
  const names = [...backends.values()].filter(b => b.adapter === 'openai-chat' || b.adapter === 'anthropic').map(b => b.name);
  const d = String(L.get('gptel-backend'));
  const n = (await Ed.readMini(`API key for backend (default ${d}): `, '', () => names, { kind: 'gptel-backend', def: d, annotate: x => getKey(x) ? 'key stored' : 'no key' })).trim() || d;
  return [n, await readSecret(`Key for ${n} (RET to finish, empty clears): `)];
}, 'BACKEND KEY', 'Store the API key for BACKEND in this browser (never in init.scm).', ([n, key]: SchemeValue[]) => {
  setKey(str(n), String(key || '').trim());
  Ed.message(key ? `gptel: key stored for ${n}` : `gptel: key cleared for ${n}`); return false;
});
async function pickMenu(title: string, items: string[][]) {
  const labels = items.map(([k, label]) => `${k}  ${label}`);
  const pick = await Ed.readMini(title, '', () => labels, { require: true, kind: 'gptel-menu' });
  const it = items.find(([k, label]) => `${k}  ${label}` === pick || k === pick);
  return it ? it[2] : null;
}
const PRESET_MENU = [
  ['n', 'new assistant chat', 'gptel-chat'], ['o', 'open saved chat', 'gptel-chat-open'], ['M', 'edit memory', 'gptel-edit-memory'],
  ['p', 'set preset', 'gptel-set-preset'], ['b', 'select backend', 'gptel-backend-select'], ['m', 'select model', 'gptel-model-select'],
  ['k', 'set api key', 'gptel-set-api-key'], ['e', 'set effort (Claude)', 'gptel-set-effort']];
const MAIN_MENU = [
  ['s', 'send', 'gptel-send'], ['r', 'rewrite region', 'gptel-rewrite'], ['a', 'abort', 'gptel-abort'], ['c', 'new chat buffer', 'gptel'],
  ['p', 'set preset', 'gptel-set-preset'], ['b', 'select backend', 'gptel-backend-select'], ['m', 'select model', 'gptel-model-select'],
  ['k', 'set api key', 'gptel-set-api-key'], ['e', 'set effort (Claude)', 'gptel-set-effort']];
const menuTitle = () => `gptel [${L.get('gptel-preset')} | ${L.get('gptel-backend')}${L.get('gptel-model') ? ' ' + L.get('gptel-model') : ''}]: `;
CMD('gptel-preset-menu', async () => [await pickMenu(menuTitle(), PRESET_MENU)], 'COMMAND', 'Chat, preset, backend, model and key picks (SPC g l).', ([c]: SchemeValue[]) => c ? Ed.callInteractively(intern(String(c))) : false);
CMD('gptel-menu', async () => [await pickMenu(menuTitle(), MAIN_MENU)], 'COMMAND', 'Send, rewrite, abort and settings (SPC g L).', ([c]: SchemeValue[]) => c ? Ed.callInteractively(intern(String(c))) : false);
CMD('gptel-rewrite', async () => {
  const b = cur(), ver = b.ver;
  const r = takeRegion(b);
  if (!r) signal('user-error', 'gptel-rewrite needs a region');
  const [s, e] = r!, target: AIRewriteTarget = { b, ver, s, e };
  return [s, e, await Ed.readMini('Rewrite instruction: ', ''), target];
}, 'START END INSTRUCTION', 'Ask the model to rewrite the region per INSTRUCTION; the result replaces it after confirmation.', ([s, e, ins, target]: [number, number, SchemeValue, AIRewriteTarget?]) => {
  if (!target) { const b = cur(); target = { b, ver: b.ver, s, e }; }
  sendRewrite(target, str(ins)); return false;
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
function stringAlist(v: SchemeValue) {
  const o: Record<string, string> = Object.create(null);
  if (v === undefined || v === false) return o;
  for (const p of arr(v)) {
    if (!(p instanceof L.Pair)) return signal('wrong-type-argument', 'expected an alist');
    o[strOf(p.car) ?? str(p.car)] = String(p.cdr instanceof L.Pair ? p.cdr.car : p.cdr);
  }
  return o;
}
function legacyBackend(name: string, adapter: string, endpoint: string, o: Record<string, SchemeValue>, defaultModels: string[] = []) {
  const tiers = stringAlist(o.tiers);
  const models = o.models === undefined || o.models === false ? defaultModels : arr(o.models).map(x => strOf(x) ?? str(x));
  const listed = models.length ? models : Object.values(tiers);
  const b = new Backend(name, adapter, endpoint, tiers.default ?? listed[0] ?? false,
    backendHost.credential(o.key ?? false, true), o['file-rules'] === undefined ? NIL : rulesOf(o['file-rules']), listed, tiers);
  register(b, { key: o.key instanceof Sym ? o.key.name : o.key ?? (adapter === 'openai-chat' || adapter === 'anthropic' ? 'store' : false), headers: stringAlist(o.headers), stream: o.stream !== false });
  return backendHost === pageBackendHost ? name : b;
}
function legacyHttp(adapter: EdAIHttpAdapter, name: SchemeValue, args: SchemeValue[]) {
  const o = keywordArgs(args, adapter === 'openai-chat' ? 'gptel-make-openai' : 'gptel-make-anthropic');
  const defaults = httpDefaults[adapter], page = backendHost === pageBackendHost;
  const host = strOf(o.host), protocol = strOf(o.protocol), url = strOf(o.url);
  if (!page && adapter === 'openai-chat' && !host && !url)
    return signal('user-error', 'gptel-make-openai: an openai backend needs :host or :url');
  const base = host && /^https?:\/\//.test(host) ? host : host ? `${protocol || 'https'}://${host}`
    : protocol ? defaults.base.replace(/^https/, protocol) : defaults.base;
  const path = strOf(o.endpoint) || defaults.path;
  // edwind historically resolved :endpoint as a URL reference; the page appended it to :host.
  const endpoint = url || (page ? endpointFor(adapter, base, path) : new URL(path, base.replace(/\/+$/, '') + '/').href);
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
if (!daemonImage) legacyClaude([]);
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
D('gptel-chat-buffer?', '&optional BUFFER', '#t when BUFFER is a gptel chat buffer.', ([b]: SchemeValue[]) => isChat(b === undefined ? cur() : Ed.toBuffer(b)));

globalThis.EdAI = { presets, tools: TOOLS, AIError, send, buildRequest, parseChat, isChat, mcpManifest, grepFiles, memoryText, SANDBOX };
})();
