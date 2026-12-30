/// <reference path="../src/ai-backends.d.ts" />
// The model layer (spec §12, §14.3, R14.4–R14.7, R12.13–R12.14, R16.15, R16.19): edwind holds the provider
// keys and runs every model call, for `sample` (a completion streamed to a web client, §12.2) and for gptel
// in the server image (§12.3).
//
// This adapter imports edit.json `models` into the editor owner's shared backend registry (src/ai.ts).
// scm/models.scm provides programmatic requests and scm/microagent-commands.scm provides the interactive commands.
//
// Credentials (R14.5–R14.7): `(credential NAME)` is an opaque handle for the file NAME in
// $CREDENTIALS_DIRECTORY (systemd LoadCredential), bound to the origin of the backend it is configured for.
// The handle holds the name and the origin only; the key is read from the file when a request needs it and
// goes nowhere but the one request header. Printing gives #<credential NAME>; nothing else can reach the
// key: not string-append, not equal?, not the image writer, not a log line, not a condition's irritants.
//
// Network (R14.4): one primitive, `http-request`, an HTTPS client (plain http only to loopback). A
// credential is attached only to a request on its own origin (else the condition `credential-origin`);
// redirects are followed only on the same origin while a credential is attached; a cross-origin redirect
// fails the request. Scheme code may call http-request on any URL without a credential.
//
// Threads: http-request and the model calls are generator primitives (yield S.Block while they wait), so
// the image keeps sequencing edits meanwhile; a gptel stream runs on a background thread attributed to
// {kind: "agent", agent: "gptel:<backend>"} (R12.9) and every chunk wait is a blocking point that lets its
// edits out to every frame (R4.41). A `sample` runs on a background thread too, with JS callbacks that send
// the stream to its web client.
//
// Limits and accounting (§12.4): at most MAX_CONCURRENT model requests run at once (the rest queue), each
// under a 10 min deadline, with the provider's rate-limit retry (3 attempts, exponential, retry-after
// honoured). Each request logs one line (backend, model, tier, tokens, latency, caller; never the prompt or
// the key) and appends the same to <stateDir>/usage.jsonl, available to Scheme via `model-usage-summary`.
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { ProtoError } from './proto.mts';
import { Aborted, jsonToScheme } from './threads.mts';
import type { LookupFunction } from 'node:net';
import type { Server, Log, Lisp, SchemeValue, ModelsConfig } from './main.mts';
import type { Client } from './session.mts';
import type { WireMessage } from './proto.mts';
import type { SchemeGen, Thread } from './threads.mts';
import { installAi } from './ai-daemon.mts';
import { piCatalog } from './pi-catalog.mts';
import { Credential, piLoginChoices, Gate, INFILL_DEADLINE_MS, isChatBackend,
  isLoopbackHost, MAX_CONCURRENT, MAX_PROMPT_BYTES, MAX_TOOL_ROUNDS, ProviderModels,
  readCredentialSecret } from './ai-models.mts';
import type { Backend, ChatBackend, ChatMessage, InfillBackend, InfillRequest, ModelHttpRequest, ModelHttpResponse,
  ModelRequest, ModelSignal, RoundResult, ToolCallRequest, Usage } from './ai-models.mts';
import { defineModelAccounting, driveModelRoundG, legacyModelCaller, ModelAccounting, modelErrorCode, validModelCaller } from './ai-model-accounting.mts';
import { installSchemeHttp } from './scheme-http.mts';
import type { SchemeHttpHop } from './scheme-http.mts';

export { CREDENTIAL_NAME, Credential, Gate, MAX_CONCURRENT, MAX_PROMPT_BYTES,
  MAX_ROUND_CALLS, MAX_TOOL_ROUNDS, MAX_TOOL_VALUE_BYTES, REQUEST_DEADLINE_MS, RETRY_ATTEMPTS, RoundDelta,
  validToolIdentifier } from './ai-models.mts';
export type { Backend, ChatBackend, ChatMessage, ImageInput, InfillBackend, InfillRequest, ModelRequest,
  RoundResult, Tiers, ToolCallRequest, ToolHistory, ToolHistoryBlock, ToolSpec, Usage } from './ai-models.mts';

/* The evaluator S of src, outside this program's types like the rest of L. */
type Scheme = Lisp['S'];
/* A generator primitive's body: yields S.Block while it waits, returns R. */
type Gen<R> = Generator<SchemeValue, R, SchemeValue>;
type PrimFn = (args: SchemeValue[]) => SchemeValue;
type PrimGen = (args: SchemeValue[]) => SchemeGen;

type LegacyRequest = {
  request: ModelRequest;
  messages: { role: string; content: string; source?: SchemeValue }[];
  project?: SchemeValue;
};
/* The callbacks of completeG: onText(full) synchronous, onTextG(full) between chunks, toolG(call) the tool's result. */
export interface ModelHooks {
  checkSend?: () => void;
  onText?: (full: string) => void;
  onTextG?: ((full: string) => SchemeGen) | null;
  toolG?: (call: ToolCallRequest) => Gen<string>;
}
export interface ModelResult { text: string; truncated: boolean; model: string | null; tier: string; usage: Usage; rounds: number }
/* A sample being streamed to a web client (§12.2). */
export interface ToolAnswer { error?: string; result?: unknown }
export interface SampleStream {
  text: string;
  pending: Map<string, { resolve: (a: ToolAnswer) => void; reject: (e: unknown) => void }>;
  ended: boolean; job: EdJob<ModelResult> | null;
}
type SampleError = { t: 'sample.error'; sid: string; code: string; message: string; text?: string };

export const name = 'models';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCM_FILE = path.join(HERE, '..', 'scm', 'models.scm');
/* Interactive commands, which frames load as well. */
const COMMANDS_FILE = path.join(HERE, '..', 'scm', 'microagent-commands.scm');
/* ---------- credentials (R14.5–R14.7) ---------- */
export const piFile = path.resolve(process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi/agent'), 'auth.json');
export const credentialsDirectory = (): string | null => process.env.CREDENTIALS_DIRECTORY || null;
/* The key of handle C, read from its file now, or null when the directory or the file is missing or empty. */
const readCredentialFile = (name: string): string | null => {
  const dir = credentialsDirectory();
  return dir ? fs.readFileSync(path.join(dir, name), 'utf8') : null;
};
export const readSecret = (c: Credential): string | null => readCredentialSecret(c.name, readCredentialFile);
export const originOf = (url: string): string | null => { try { return new URL(String(url)).origin; } catch (e) { return null; } };
export const isLoopback = (url: string): boolean => { try { return isLoopbackHost(new URL(String(url)).hostname); } catch { return false; } };
const loopbackLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    const local = addresses?.filter(({ address }) => isLoopbackHost(address));
    if (err || !local?.length) callback(err ?? new Error('localhost did not resolve to loopback'), '');
    else if (options.all) callback(null, local);
    else callback(null, local[0].address, local[0].family);
  });
};
/* ---------- the HTTP engine ---------- */
/* Raw bytes are decoded incrementally and only on demand, after the receive boundary. */
function modelResponse(r: { status: number; headers: Record<string, string | undefined> }, maxBytes: number,
    read: () => Promise<IteratorResult<Uint8Array>>, stop: () => void, decoder = new TextDecoder()): ModelHttpResponse {
  let used = 0, ended = false;
  return { ...r,
    async next() {
      while (!ended) {
        const { value, done } = await read();
        if (done) { ended = true; return decoder.decode() || null; }
        if ((used += value.byteLength) > maxBytes) throw new Error('AI model response exceeded its size limit');
        const text = decoder.decode(value, { stream: true });
        if (text) return text;
      }
      return null;
    },
    cancel() { ended = true; stop(); },
  };
}

function openNodeHttp(r: SchemeHttpHop, u: URL, decoder?: TextDecoder): Promise<ModelHttpResponse> {
  const mod = u.protocol === 'https:' ? https : http;
  // The DNS loopback alias may only connect to a loopback address.
  const lookup = r.fixedLoopback && u.hostname === 'localhost' ? loopbackLookup : undefined;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, { method: r.method, headers: r.headers, signal: r.signal as AbortSignal, agent: false, lookup }, res => {
      const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));
      // An error before the consumer advances the iterator is still reported by the iterator.
      res.on('error', () => {});
      const body = res[Symbol.asyncIterator]();
      resolve(modelResponse({ status: res.statusCode!, headers }, r.maxBytes, () => body.next(), () => req.destroy(), decoder));
    });
    req.once('error', reject);
    req.end(r.body);
  });
}

async function openModelHttp(r: ModelHttpRequest): Promise<ModelHttpResponse> {
  const u = new URL(r.url), signal = r.signal as AbortSignal;
  if (r.fixedLoopback && u.hostname === 'localhost') return openNodeHttp(r, u);
  const res = await fetch(u, { method: r.method, headers: r.headers, body: r.body, signal, redirect: 'manual' });
  const reader = res.body?.getReader();
  return modelResponse({ status: res.status, headers: Object.fromEntries(res.headers) }, r.maxBytes,
    async () => {
      const read = await reader?.read();
      return read && !read.done ? { done: false, value: read.value } : { done: true, value: undefined };
    },
    () => { void reader?.cancel().catch(() => {}); });
}

function modelRetryWait(ms: number, signal: ModelSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try { signal.throwIfAborted(); } catch (e) { reject(e); }
    };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms).unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}


/* ---------- the module ---------- */
export class Models {
  declare server: Server; declare log: Log; declare L: Lisp; declare S: Scheme;
  declare cfg: ModelsConfig;
  declare credentials: Map<string, string>;
  declare catalog: EdAIBackendRegistry;
  declare backends: ReadonlyMap<string, Backend>;
  declare gate: Gate; declare accounting: ModelAccounting;
  declare provider: ProviderModels;
  declare streams: Map<Client, Map<string, SampleStream>>;
  declare stopped: boolean;
  constructor(server: Server) {
    this.server = server; this.log = server.log; this.L = server.L; this.S = server.L.S;
    this.cfg = server.cfg.models && typeof server.cfg.models === 'object' ? server.cfg.models : {};
    this.catalog = globalThis.EdAIBackends;
    this.provider = new ProviderModels({
      parseUrl: s => new URL(s), byteLength: Buffer.byteLength, readCredential: readCredentialFile,
      piCatalog, piFile, piMetadata() {
        if (!fs.existsSync(piFile)) return null;
        const stat = fs.lstatSync(piFile);
        return stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size <= 1024 * 1024 ? fs.readFileSync(piFile, 'utf8') : null;
      },
      async *piRound(input, signal) { return yield* (await import('./pi-provider.mts')).piRound(input, signal); },
      open: openModelHttp, sleep: modelRetryWait,
      error: (kind, message, irritants = []) => new this.S.SchemeError(kind, message, irritants),
      warn: (backend, reason) => this.log.warn('models', { backend, event: 'ignored credential', reason }),
      retry: (backend, status, attempt, waitMs) => this.log.info('model', { backend, event: 'retry', status, attempt, waitMs }),
    }, this.catalog, this.S.NIL);
    this.credentials = this.provider.credentials;
    this.backends = this.provider.backends;
    this.gate = new Gate(MAX_CONCURRENT);
    const usageFile = path.join(server.cfg.stateDir, 'usage.jsonl');
    this.accounting = new ModelAccounting(this.S, {
      read() {
        try { return fs.readFileSync(usageFile, 'utf8'); }
        catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
      },
      append(line) { fs.appendFileSync(usageFile, line, { mode: 0o600 }); },
    }, this.log);
    this.streams = new Map();                           // connection -> sid -> sample stream
    this.stopped = false;
  }

  /* ---------- configuration (R12.3, §15.2) ---------- */
  /* R12.4: a backend is usable with a readable credential, or with none on a loopback origin (a local server). */
  usable(b: Backend | null | undefined): boolean { return this.provider.usable(b); }
  backendNamed(x: SchemeValue, who = 'gptel'): ChatBackend {
    return this.provider.backendNamed(x instanceof this.S.Sym ? x.name : x, who, v => this.S.write(v));
  }
  infillBackend(x: SchemeValue): InfillBackend { return this.provider.infillBackend(x instanceof this.S.Sym ? x.name : x); }
  chatBackends(): IterableIterator<ChatBackend> { return this.provider.chatBackends(); }
  currentBackend(): ChatBackend | null {
    let nm: string | null = null;
    try { const v = this.L.get('gptel-backend'); nm = v instanceof this.S.Sym ? v.name : typeof v === 'string' ? v : null; } catch (e) { /* unbound */ }
    const preferred = nm ? this.backends.get(nm) : undefined;
    return preferred && isChatBackend(preferred) ? preferred : null;
  }
  /* The backend a request may use now: the current one when usable, else a user-error naming what is missing (R12.4). */
  requireUsable<B extends Backend>(b: B, who: string): B { return this.provider.requireUsable(b, who, this.usable(b)); }
  backendInfo(b: Backend) { return this.provider.backendInfo(b, this.usable(b)); }
  resolve(b: Backend, requestedTier: unknown, model: unknown) { return this.provider.resolve(b, requestedTier, model); }
  status() {
    const b = this.currentBackend();
    const on = this.usable(b) && !this.provider.piProfile(b);
    return { sample: on, models: on ? { ...b!.tiers } : {}, modelRequests: this.accounting.running, modelQueued: this.gate.queued };
  }

  /* ---------- one model request (shared by sample and gptel) ---------- */
  /* REQ: {model, tier, system, messages: [{role, content, images?}], tools: [{name, description, inputSchema}],
     maxTokens, effort, temperature, caller}. HOOKS: onText(full) (synchronous), onTextG(full) (a generator run
     between chunks, for Scheme callbacks) and toolG({callId, name, input}) (a generator returning the result
     string). Returns {text, truncated, model, tier, usage: {input, output}, rounds}. */
  *completeG(b: ChatBackend, req: ModelRequest, hooks: ModelHooks): Gen<ModelResult> {
    const self = this, abort = new AbortController();
    return yield* this.accounting.trackG(this.gate, b, req, error => abort.abort(error), function* (deadline, usage) {
      const messages = req.messages.slice();
      let text = '';
      for (let rounds = 1; ; rounds++) {
        const round = self.provider.singleRound(b, { ...req, messages }, {
          signal: abort.signal, deadline, usage, checkSend: hooks.checkSend ?? (() => {}),
        });
        let part = '', result: RoundResult;
        try {
          for (;;) {
            const step: Awaited<ReturnType<typeof round.next>> = yield new self.S.Block(round.next(), 'Pi AI');
            if (step.done) { result = step.value; break; }
            if (typeof step.value === 'symbol') continue;
            part += step.value.text;
            const full = joinRounds(text, part);
            hooks.onText?.(full);
            if (hooks.onTextG) yield* hooks.onTextG(full);
          }
        } finally { void round.return(undefined!).catch(() => {}); }
        text = joinRounds(text, part);
        // Only the web sample protocol takes tab-supplied tool results. The
        // editor's agent loop is ai-run-turn in Scheme.
        if (!result.calls.length || !hooks.toolG || rounds >= MAX_TOOL_ROUNDS)
          return { text, truncated: result.reason !== 'done', model: req.model, tier: req.tier, usage, rounds };
        const results = [];
        for (const call of result.calls) results.push({ id: call.callId, name: call.name, text: String(yield* hooks.toolG(call)), isError: false, source: null });
        messages.push({ role: 'assistant', content: part, toolHistory: { text: part, blocks: result.toolBlocks!, results, bytes: 0 } });
      }
    }, true);
  }

  *singleRoundG(b: ChatBackend, req: ModelRequest, checkSend: () => void, beginReceive: () => Gen<void>): Gen<RoundResult> {
    const abort = new AbortController();
    return yield* this.accounting.trackG(this.gate, b, req, error => abort.abort(error), (deadline, usage) =>
      driveModelRoundG(this.S, this.provider.singleRound(b, req, { checkSend, signal: abort.signal, deadline, usage }), abort.signal, beginReceive), true);
  }

  *infillG(b: InfillBackend, req: InfillRequest, checkSend: () => void, beginReceive: () => Gen<void>): Gen<RoundResult> {
    const abort = new AbortController();
    return yield* this.accounting.trackG(this.gate, b, req, error => abort.abort(error), deadline =>
      driveModelRoundG(this.S, this.provider.infill(b, req, { checkSend, signal: abort.signal, deadline }), abort.signal, beginReceive),
    true, INFILL_DEADLINE_MS);
  }
  messageOf(e: any): string { // any: a condition of the evaluator, or whatever else was thrown
    const S = this.S;
    if (e instanceof S.Unwind) return 'cancelled';
    if (e instanceof S.SchemeError) return S.errorMessage(e);
    return e && e.message ? e.message : String(e);
  }

  /* ---------- sample: a completion streamed to a web client (§12.2) ---------- */
  /* The request of a sample: INPUT is a string or a list of {role, content}; IMAGES go on the last user
     message; CALLER labels it in the usage log (default `web`). */
  sampleRequest(b: Backend, msg: WireMessage): ModelRequest {
    const { input, images, tools, effort, caller } = msg;
    if (caller !== undefined && !validModelCaller(caller)) throw new ProtoError('bad_request', 'sample.caller is 1 to 32 of a-z, 0-9 and -');
    let messages: ChatMessage[];
    if (typeof input === 'string') messages = [{ role: 'user', content: input }];
    else if (Array.isArray(input)) messages = input.filter(m => m && typeof m === 'object' && typeof m.role === 'string').map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') }));
    else throw new ProtoError('bad_request', 'sample.input is a string or a list of messages');
    if (!messages.length) throw new ProtoError('bad_request', 'sample.input is empty');
    if (Array.isArray(images) && images.length) {
      let i = messages.length - 1; while (i >= 0 && messages[i].role !== 'user') i--;
      if (i < 0) { messages.push({ role: 'user', content: '' }); i = messages.length - 1; }
      messages[i] = { ...messages[i], images: images.filter(x => x && typeof x === 'object' && typeof x.data === 'string') };
    }
    const { model, tier } = this.resolve(b, msg.modelTier, msg.model);
    return { model, tier, messages, tools: Array.isArray(tools) ? tools.filter(t => t && typeof t.name === 'string') : [], effort: typeof effort === 'string' && effort ? effort : null, caller: caller || 'web' };
  }
  onSample(client: Client, msg: WireMessage) {
    const S = this.S;
    if (client.closed) return;
    const sid = msg.sid;
    if (typeof sid !== 'string' || !sid) throw new ProtoError('bad_request', 'sample needs a sid');
    const fail = (code: string, message: string, text?: string) => { const m: SampleError = { t: 'sample.error', sid, code, message }; if (text) m.text = text; client.send(m); };
    /* §7.9: streams are routed only for web clients, which deliver them to a page's tab. */
    if (client.kind !== 'web') { fail('bad_request', 'sample streams are routed for web clients only'); return; }
    const existing = this.streams.get(client);
    if (existing?.has(sid)) { fail('bad_request', `stream ${sid} is already running`); return; }
    const b = this.currentBackend();
    if (!this.usable(b) || this.provider.piProfile(b)) { fail('sampling_disabled', b && b.credential ? `no language model: ${b.credential.__print()} is not loaded` : 'no language model is configured'); return; }
    if (Buffer.byteLength(JSON.stringify(msg.input ?? '')) + Buffer.byteLength(JSON.stringify(msg.images ?? [])) > MAX_PROMPT_BYTES) { fail('too_large', `the prompt is over ${MAX_PROMPT_BYTES >> 20} MiB`); return; }
    let req: ModelRequest;
    try { req = this.sampleRequest(b!, msg); } catch (e) { fail('bad_request', e.message); return; }
    const tab = typeof msg.tab === 'string' ? msg.tab : null;
    const stream: SampleStream = { text: '', pending: new Map(), ended: false, job: null };
    const streams = existing ?? new Map<string, SampleStream>();
    if (!existing) this.streams.set(client, streams);
    streams.set(sid, stream);
    const finish = () => {
      stream.ended = true;
      streams.delete(sid);
      if (!streams.size) this.streams.delete(client);
    };
    const self = this;
    const send = (m: WireMessage) => { if (!stream.ended && !client.closed) client.send(m); };
    const cancelled = () => new S.SchemeError('cancelled', 'the sample was cancelled', []);
    let context: EdJobContext | undefined, failure: { error: unknown } | null = null;
    const thread = this.server.threads.spawn(function* () {
      try {
        const r = yield* self.completeG(b!, req, {
          onText: full => {
            if (client.closed) { stream.job?.cancel(); throw cancelled(); }
            if (full !== stream.text) {
              context?.write(full.slice(stream.text.length));
              context?.progress({ message: 'Writing' });
              stream.text = full;
              send({ t: 'sample.text', sid, text: full });
            }
          },
          /* R12.5: the tool runs in the tab that asked; the thread waits for its tool_result or tool_error. */
          *toolG(call: ToolCallRequest) {
            if (client.closed) { stream.job?.cancel(); throw cancelled(); }
            const p = Promise.withResolvers<ToolAnswer>();
            stream.pending.set(call.callId, p);
            context?.progress({ message: `Waiting for ${call.name}` });
            try {
              send({ t: 'sample.tool', sid, callId: call.callId, name: call.name, input: call.input });
              const a: ToolAnswer = yield new S.Block(p.promise, `tool ${call.name} in the tab`);
              context?.progress({ message: 'Thinking' });
              return a.error !== undefined ? `Error: ${a.error}` : (typeof a.result === 'string' ? a.result : JSON.stringify(a.result ?? ''));
            } finally { stream.pending.delete(call.callId); }
          },
        });
        send({ t: 'sample.done', sid, text: r.text, truncated: r.truncated, modelTierApplied: r.tier, modelApplied: r.model });
        return r;
      } catch (e) {
        failure = { error: e };
        const m: SampleError = { t: 'sample.error', sid, code: modelErrorCode(self.S, e), message: self.messageOf(e) };
        if (stream.text) m.text = stream.text;
        send(m);
      } finally { finish(); }
    }, { kind: 'background', name: `sample ${sid}`, by: { kind: 'web', cid: client.cid, device: client.device, tab }, debugOnError: false });
    const stop = () => {
      const error = cancelled();
      for (const waiter of stream.pending.values()) waiter.reject(error);
      stream.pending.clear();
      thread.interrupt(error);
      return thread.done.then(() => {}, () => {
        // Interrupting a never-entered generator cannot run its catch/finally.
        if (!stream.ended) {
          send({ t: 'sample.error', sid, code: 'cancelled', message: 'the sample was cancelled' });
          finish();
        }
      });
    };
    const jobs: EdJobs = this.server.Ed.jobs;
    const job = stream.job = jobs.start<ModelResult>({ name: `Sample ${b!.name}`, kind: 'ai', quiet: true }, ctx => {
      context = ctx;
      ctx.progress({ message: 'Thinking' });
      ctx.onCancel(stop);
      return thread.done.then(value => {
        if (failure) throw failure.error;
        return value;
      });
    });
    void job.promise.catch(() => { if (job.state === 'cancelled' && !context) void stop(); });
  }
  onToolAnswer(client: Client, msg: WireMessage) {
    const s = this.streams.get(client)?.get(typeof msg.sid === 'string' ? msg.sid : '');
    if (!s || typeof msg.callId !== 'string') return;
    const p = s.pending.get(msg.callId); if (!p) return;
    s.pending.delete(msg.callId);
    if (msg.t === 'tool_error') p.resolve({ error: typeof msg.message === 'string' ? msg.message : 'tool error' });
    else p.resolve({ result: msg.result === undefined ? '' : msg.result });
  }
  /* R12.8: cancel aborts the HTTP request (the thread is interrupted at its wait and tears it down). */
  onCancel(client: Client, msg: WireMessage) {
    const s = this.streams.get(client)?.get(typeof msg.sid === 'string' ? msg.sid : '');
    s?.job?.cancel();
  }
  onDisconnect(client: Client) {
    const streams = this.streams.get(client);
    if (streams) for (const stream of streams.values()) stream.job?.cancel();
  }
  limits() { return { maxPromptBytes: MAX_PROMPT_BYTES, images: !!this.currentBackend(), tools: true }; }

  /* ---------- Scheme (models.scm builds on these) ---------- */
  /* Scheme may attach an ai-region snapshot to a prompt or individual message and name a project root. */
  requestOf(b: Backend, alist: SchemeValue, who: string): LegacyRequest {
    const S = this.S;
    const o: Record<string, SchemeValue> = Object.create(null);
    for (const p of S.arr(alist)) {
      if (!(p instanceof S.Pair) || !(p.car instanceof S.Sym))
        throw new S.SchemeError('wrong-type-argument', `${who}: a request is an alist with symbol keys`, []);
      o[p.car.name] = p.cdr;
    }
    const strOrNull = (v: SchemeValue): string | null => v === undefined || v === false ? null : v instanceof S.Sym ? v.name : typeof v === 'string' ? v : null;
    const messages: LegacyRequest['messages'] = [];
    if (typeof o.prompt === 'string') messages.push({ role: 'user', content: o.prompt, source: o.source });
    else if (o.source !== undefined && o.source !== false)
      throw new S.SchemeError('user-error', `${who}: put the source inside each structured message`, []);
    if (o.messages !== undefined && o.messages !== false) {
      for (const m of S.arr(o.messages)) {
        const mo: Record<string, SchemeValue> = Object.create(null);
        for (const p of S.arr(m)) if (p instanceof S.Pair && p.car instanceof S.Sym) mo[p.car.name] = p.cdr;
        const role = strOrNull(mo.role), content = typeof mo.content === 'string' ? mo.content : null;
        if ((role !== 'user' && role !== 'system' && role !== 'assistant') || content === null)
          throw new S.SchemeError('user-error', `${who}: each message needs a valid role and text content`, []);
        messages.push({ role, content, source: mo.source });
      }
    }
    if (!messages.length) throw new S.SchemeError('user-error', `${who}: nothing to send`, []);
    const { model, tier } = this.resolve(b, strOrNull(o.tier), strOrNull(o.model));
    if (typeof o.system === 'string' && o.system) messages.push({ role: 'system', content: o.system });
    const caller = legacyModelCaller(S, o.caller, who);
    const req: ModelRequest = { model, tier, messages: [], tools: [], caller };
    if (typeof o['max-tokens'] === 'number') req.maxTokens = o['max-tokens'];
    if (typeof o.temperature === 'number') req.temperature = o.temperature;
    const effort = strOrNull(o.effort); if (effort) req.effort = effort;
    return { request: req, messages, project: o.project };
  }
  resultAlist(r: ModelResult): SchemeValue {
    return jsonToScheme(this.S, { text: r.text, truncated: r.truncated, model: r.model, tier: r.tier, 'input-tokens': r.usage.input, 'output-tokens': r.usage.output, rounds: r.rounds });
  }

  /* ---------- install ---------- */
  install() {
    const { server, L, S } = this;
    this.catalog.useHost(this.provider.host);
    this.provider.configure(this.cfg);
    server.statusProviders.push(() => this.status());
    server.onMessage('sample', (client, msg) => this.onSample(client, msg));
    server.onMessage('tool_result', (client, msg) => this.onToolAnswer(client, msg));
    server.onMessage('tool_error', (client, msg) => this.onToolAnswer(client, msg));
    server.onMessage('cancel', (client, msg) => this.onCancel(client, msg));
    server.onDisconnect(client => this.onDisconnect(client));
    /* `call{cmd: "sample-limits"}` (§12.2): what a sample may carry. */
    server.defineCommand('sample-limits', () => ({ value: this.limits() }));
    server.defineCommand('model-backends', () => ({ value: Array.from(this.chatBackends(), b => this.backendInfo(b)) }));
    this.definePrimitives();
    installAi(server, this);
    L.defvar('gptel-tiers', jsonToScheme(S, this.backends.get(this.provider.preferred || '')?.tiers || {}), 'Alist of tier name to model for the default backend (R12.6).');
    L.defvar('gptel-backend', this.provider.preferred, 'Name of the backend gptel uses.');
    L.evalText(fs.readFileSync(SCM_FILE, 'utf8'));
    L.evalText(fs.readFileSync(COMMANDS_FILE, 'utf8'));
    L.evalText(fs.readFileSync(path.join(HERE, '..', 'scm', 'ai-agent.scm'), 'utf8'));
    L.evalText(fs.readFileSync(path.join(HERE, '..', 'scm', 'microagent.scm'), 'utf8'));
    /* The frame-side default names no server backend: point gptel at the configured one (R12.3). */
    const cur = L.get('gptel-backend');
    const selected = this.backends.get(cur instanceof S.Sym ? cur.name : String(cur));
    if (!selected || !isChatBackend(selected)) L.set('gptel-backend', this.provider.preferred);
    this.log.info('models', { backends: [...this.backends.keys()], credentials: [...this.credentials.keys()], sample: this.status().sample, credentialsDirectory: !!credentialsDirectory() });
  }
  definePrimitives() {
    const { server, L, S } = this, self = this;
    const D = (nm: string, args: string, doc: string, fn: PrimFn, gen?: PrimGen) => { const f = L.D(nm, args, doc, fn); f.where = 'server'; if (gen) f.gen = gen; return f; };
    const blocking = (nm: string, args: string, doc: string, gen: PrimGen) => D(nm, args, doc, () => { throw new S.SchemeError('cannot-block', `${nm}: cannot wait here`, []); }, gen);
    installSchemeHttp(L, this.provider, {
      parseUrl: s => new URL(s), byteLength: Buffer.byteLength, readCredential: readCredentialFile,
      cancellation: () => new AbortController(),
      open: async r => openNodeHttp(r, new URL(r.url), new TextDecoder('utf-8', { ignoreBOM: true })),
    }, 'server');

    /* Legacy daemon selection and status; constructor and registry are shared with the frame. */
    D('gptel-backends', '', 'Names of the defined chat backends.', () => S.listOf(Array.from(this.chatBackends(), b => b.name)));
    D('gptel-backend?', 'x', '#t if X is a chat backend.', ([x]) => this.catalog.is(x) && isChatBackend(x));
    D('%backend', 'name-or-backend', 'The backend named NAME, or a user-error.', ([x]) => this.backendNamed(x));
    D('%backend-info', 'name-or-backend', 'An alist describing the backend: name kind url origin credential (its name) models tiers usable.', ([x]) => jsonToScheme(S, this.backendInfo(this.backendNamed(x))));
    D('%backend-usable?', 'name-or-backend', '#t when the backend can be used now (R12.4).', ([x]) => this.usable(this.backendNamed(x)));
    D('%pi-refresh', '', 'Read newly connected Pi accounts.', () => { this.provider.discoverPi(); return false; });
    D('%pi-logins', '', 'Pi sign-in methods.', () => S.listOf(piLoginChoices(piCatalog)));
    D('%microagent-login', 'choice', 'Select a Pi login on this owner.', ([choice]) => {
      const name = this.provider.discoverPi(S.str(choice, 'microagent-login').split(' / ')[0]);
      if (!name) throw new S.SchemeError('user-error', 'Sign in on the daemon host with edwin -nw -f microagent-login, then pick Model here.', []);
      return name;
    });
    D('%current-backend', '', 'The backend gptel-backend names, or the default.', () => this.currentBackend() || false);

    const jobs: EdJobs = server.Ed.jobs;
    const runningGptel = (owner: unknown) => jobs.list().find(j => j.kind === 'ai' && j.name.startsWith('gptel ') && j.state === 'running' && j.owner === owner);
    D('%gptel-running?', 'buffer', '#t while a gptel request is running in BUFFER.', ([b]) => !!runningGptel(b));
    D('%gptel-abort', 'buffer', 'Cancel the gptel request running in BUFFER, if any.', ([b]) => {
      const job = runningGptel(b);
      if (!job) return false;
      job.cancel(); return true;
    });

    function gptelThread(b: ChatBackend, pending: LegacyRequest, owner: EdJobOwner, marker: SchemeValue,
        cb: SchemeValue, done: SchemeValue, fail: SchemeValue, foreground = false) {
      const principal = server.threads.current, boundary = server.aiBoundary;
      const label = `gptel ${b.name}`;
      let context: EdJobContext, failure: { error: unknown } | null = null;
      const thread = server.threads.spawn(function* () {
        let size = 0;
        try {
          const check = () => {
            context.throwIfCancelled();
            if (self.backends.get(b.name) !== b) throw new S.SchemeError('user-error', 'AI backend changed before sending', []);
          };
          const prepared = yield* boundary.prepareLegacy(principal, b, pending.messages, {
            project: pending.project, check, progress: message => context.progress({ message }),
          });
          const req = pending.request;
          req.messages = prepared.messages;
          let r: ModelResult;
          try {
            r = yield* self.completeG(b, req, {
              checkSend() { check(); prepared.recheck(); },
              onText(full) { context.write(full.slice(size)); size = full.length; context.progress({ message: 'Writing' }); },
              onTextG: cb ? function* (text) { yield* S.applyG(cb, [text]); } : null,
            });
          } catch (e) {
            if (!(e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) && !context.cancelled)
              yield* boundary.finishLegacy(prepared, 'error', check);
            throw e;
          }
          yield* boundary.finishLegacy(prepared, r.truncated ? 'length' : 'done', check);
          const result = self.resultAlist(r);
          if (done) yield* tellG(server, principal, S.applyG(done, [result]));
          return foreground ? result : r.text;
        } catch (e) {
          if (e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) throw e;
          const error = e instanceof S.SchemeError ? e : new S.SchemeError('error', 'AI request failed', []);
          failure = { error };
          if (fail) yield* tellG(server, principal, S.applyG(fail, [error]));
          return false;
        }
      }, { kind: 'background', name: label, buffer: typeof owner === 'string' ? null : owner, by: { kind: 'agent', agent: `gptel:${b.name}` }, debugOnError: false });
      const job = jobs.start({
        name: label, owner, foreground, kind: 'ai', quiet: !foreground && !!fail,
        placeholder: marker ? { buffer: marker.buffer, position: () => marker.pos ?? 0 } : undefined,
      }, ctx => {
        context = ctx;
        ctx.progress({ message: 'Thinking' });
        ctx.onCancel(() => { thread.kill(); return thread.done.then(() => {}, () => {}); });
        return thread.done.then(value => {
          if (failure) throw failure.error;
          return value;
        }, e => {
          if (e instanceof Aborted) job.cancel();
          throw e;
        });
      });
      // The Scheme API still returns its thread. A job cancelled before launch must stop it too.
      void job.promise.catch(() => { if (job.state === 'cancelled') thread.kill(); });
      if (marker) void thread.done.then(() => marker.release(), () => marker.release());
      return { thread, job };
    }

    /* A synchronous Scheme caller waits on a tracked request; its own interruption leaves the request. */
    blocking('%model-request', 'backend request [on-text]', 'Run a guarded request; optional source and project tie edited text to an ai-region snapshot. Wait for the result alist.',
      function* ([bx, alist, onText]: SchemeValue[]) {
        const b = self.requireUsable(self.backendNamed(bx, 'gptel'), 'gptel');
        const req = self.requestOf(b, alist, 'gptel');
        const cb = onText === undefined || onText === false ? null : S.proc(onText, '%model-request');
        const { job } = gptelThread(b, req, server.Ed.E.current, null, cb, null, null, true);
        return yield new S.Block(job.promise, 'a model answer');
      });
    /* The same on a new background thread attributed to the agent gptel:<backend> (R12.9); returns the thread. */
    D('%model-stream', 'backend request on-text on-done on-error [marker]', 'Start a tracked REQUEST on a background thread attributed to "gptel:<backend>". Optional MARKER follows the insert point. Return the producer thread.', ([bx, alist, onText, onDone, onError, marker]: SchemeValue[]) => {
      const b = self.requireUsable(self.backendNamed(bx, 'gptel'), 'gptel');
      const req = self.requestOf(b, alist, 'gptel');
      const cb = onText === undefined || onText === false ? null : S.proc(onText, '%model-stream');
      const done = onDone === undefined || onDone === false ? null : S.proc(onDone, '%model-stream');
      const fail = onError === undefined || onError === false ? null : S.proc(onError, '%model-stream');
      if (marker && !(marker instanceof server.Ed.Marker)) throw S.typeErr('marker', marker, '%model-stream');
      return gptelThread(b, req, marker?.buffer || null, marker, cb, done, fail).thread;
    });
    defineModelAccounting(S, this.accounting, D);
  }
  shutdown() {
    this.stopped = true;
    for (const streams of this.streams.values()) for (const stream of streams.values()) {
      stream.ended = true;
      stream.job?.cancel();
    }
    this.streams.clear();
  }
}
/** Run BODY, a callback on a background thread, and show the message it leaves in the frame that ASKED. */
export function* tellG(server: Server, asked: Thread | null, body: SchemeGen): Gen<void> {
  const { E } = server.Ed;
  E.echo = '';
  yield* body;
  if (E.echo && asked?.client) asked.client.send({ t: 'msg', frame: asked.frame?.id, level: 'info', text: E.echo });
}
const joinRounds = (a: string, b: string) => (a && b ? a + '\n\n' + b : a || b || '');

export async function install(server: Server) {
  const m = new Models(server);
  server.models = m;
  m.install();
}
export async function shutdown(server: Server) { if (server.models) server.models.shutdown(); }
