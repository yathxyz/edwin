// second-brain as edwind talks to it. A frame builds the requests and reads the answers (src/brain.ts); edwind
// holds the key, so no frame ever does, and passes on the few requests a frame needs.
//   brain-request {method, path, body?} -> {code, answer}: the HTTP status, whatever it is, and the JSON that came
//                                          with it. GET /v1/find, /v1/changes, /v1/whoami and /v1/show/REF, and
//                                          POST /v1/save; anything else is brain-refused and never sent.
//   brain-note-tags                     -> brain.noteTags
// Without an answer the condition is brain-unavailable, with unknownOutcome when a save was sent whole: it may
// have been made. A request ends with the client that asked for it.
//
// The key is a LoadCredential file, read for each request. The log has which kind of request was made and how it
// went; the key, what was asked for and what was written are in neither the log nor an error (R15.10). Plain http
// goes only to this host: loopback, or an address the request can be bound to leave from.
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { Credential, isLoopback, readSecret } from './models.mts';
import type { Server, Log } from './main.mts';
import type { Client } from './session.mts';
import type { CallResult } from './proto.mts';
import { brainMemoryPlan } from './ai-brain-memory.mts';

const TIMEOUT_MS = 15 * 1000;
/* The service holds a request for changes at most this long. */
const MAX_WAIT_S = 60;
const ANSWER_BYTES = 4 * 1024 * 1024;
const LATE = 'second-brain did not answer in time';

export interface BrainAnswer { code: number; answer: unknown }
export class BrainError extends Error {
  declare condition: 'brain-refused' | 'brain-unavailable';
  declare unknownOutcome: boolean;
  constructor(condition: BrainError['condition'], report: string, unknownOutcome = false) {
    super(report); this.condition = condition; this.unknownOutcome = unknownOutcome;
  }
}
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/* What R asks for, or null when edwind does not pass it on. A path is taken only as URL would write it, so none
   means something else by the time it is sent. KIND is what the log calls it. */
interface Route { method: 'GET' | 'POST'; kind: string; path: string; body?: string; timeoutMs: number }
function routeOf(r: unknown): Route | null {
  if (!isObj(r) || typeof r.path !== 'string' || r.path.includes('#')) return null;
  const { method, body } = r, name = r.path.split('?', 1)[0], u = URL.parse(r.path, 'http://brain.invalid');
  if (!u || u.pathname !== name) return null;
  const path = name.slice(1) + u.search;
  if (method === 'POST') return name === '/v1/save' && isObj(body) ? { method, kind: 'save', path, body: JSON.stringify(body), timeoutMs: TIMEOUT_MS } : null;
  if (method !== 'GET' || body !== undefined) return null;
  if (name === '/v1/find' || name === '/v1/whoami') return { method, kind: name.slice(4), path, timeoutMs: TIMEOUT_MS };
  if (name === '/v1/changes') {
    const wait = u.searchParams.get('wait') ?? '';
    return { method, kind: 'changes', path, timeoutMs: /^\d+$/.test(wait) ? (Math.min(Number(wait), MAX_WAIT_S) + 10) * 1000 : TIMEOUT_MS };
  }
  const ref = /^\/v1\/show\/([^/]+)$/.exec(name);
  if (!ref) return null;
  let words: string; try { words = decodeURIComponent(ref[1]); } catch { return null; }
  return /[\x00-\x1f\x7f]/.test(words) || words.split(/[/\\]/).some(p => p === '.' || p === '..') ? null
    : { method, kind: 'show', path, timeoutMs: TIMEOUT_MS };
}

function send(base: URL, key: string, r: Route, signal: AbortSignal): Promise<BrainAnswer> {
  const { promise, resolve, reject } = Promise.withResolvers<BrainAnswer>();
  const u = new URL(r.path, base), host = u.hostname.replace(/^\[|\]$/g, '');
  /* Off loopback, a plain request leaves from the address it goes to, and the kernel binds a socket only to an
     address this host holds: the check is the connection itself. */
  const local = u.protocol === 'http:' && !isLoopback(u.href);
  if (local && !net.isIP(host)) throw new BrainError('brain-unavailable', `plain http only to this host: ${host} must be one of its addresses, as a number`);
  /* SENT: the whole request was handed to the connection. Before that the service cannot have acted on it. */
  let sent = false;
  const late = AbortSignal.timeout(r.timeoutMs);
  const fail = (report: string) => reject(new BrainError('brain-unavailable', report, sent && r.method === 'POST'));
  const headers: Record<string, string | number> = { authorization: `Bearer ${key}`, 'x-session': 'edwind' };
  if (r.body !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(r.body); }
  const req = (u.protocol === 'https:' ? https : http).request(u, { method: r.method, signal: AbortSignal.any([signal, late]), ...(local ? { localAddress: host } : {}), headers }, res => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= ANSWER_BYTES) chunks.push(d);
      else { fail('second-brain\'s answer is longer than 4 MiB'); req.destroy(); }
    });
    res.on('end', () => {
      const code = res.statusCode!;
      try { resolve({ code, answer: JSON.parse(Buffer.concat(chunks).toString(), (_, v) => (typeof v === 'string' ? v.replaceAll(key, '[redacted]') : v)) }); }
      catch { fail(`second-brain answered HTTP ${code} without JSON`); }
    });
    res.on('error', e => fail(late.aborted ? LATE : `second-brain's answer broke off: ${e.message}`));
  });
  req.on('finish', () => { sent = true; });
  req.on('error', (e: NodeJS.ErrnoException) => fail(late.aborted ? LATE : local && e.code === 'EADDRNOTAVAIL'
    ? `plain http only to this host, and ${host} is not an address of it` : `second-brain cannot be reached: ${e.message}`));
  req.end(r.body);
  return promise;
}

export class BrainClient {
  declare log: Log; declare base: URL; declare credential: Credential | null; declare noteTags: string[];
  private readonly stopped = new AbortController();
  constructor(server: Server) {
    const cfg = server.cfg.brain;
    this.log = server.log;
    this.base = new URL(cfg ? (cfg.url.endsWith('/') ? cfg.url : cfg.url + '/') : 'http://localhost/');
    this.credential = cfg ? new Credential(cfg.credential, this.base.origin) : null;
    this.noteTags = cfg?.noteTags ?? [];
  }
  /* The answer to REQUEST, or a BrainError. */
  async ask(request: unknown, signal: AbortSignal): Promise<BrainAnswer> {
    const r = routeOf(request);
    if (!r) throw new BrainError('brain-refused', 'edwind does not pass this request on to second-brain');
    if (!this.credential) throw new BrainError('brain-unavailable', 'This edwind has no second-brain (brain is not set in edit.json)');
    const key = readSecret(this.credential), t = Date.now();
    if (!key || !/^[!-~]+$/.test(key)) throw new BrainError('brain-unavailable', `the credential ${this.credential.name} is not readable`);
    try {
      const a = await send(this.base, key, r, AbortSignal.any([signal, this.stopped.signal]));
      this.log.debug('brain', { what: r.kind, status: a.code, ms: Date.now() - t });
      return a;
    } catch (e) {
      if (!signal.aborted) this.log.warn('brain', { what: r.kind, error: (e as Error).message });
      throw e;
    }
  }
  stop() { this.stopped.abort(); }
}

let client: BrainClient | null = null;

// The AI tools' requests. The credential is named here for the recheck and never becomes tool data.
export const planAiMemory = brainMemoryPlan(() => {
  if (!client?.credential) throw new Error('No second-brain is configured in edwind');
  return { recipient: client.base.href.replace(/\/$/, ''), credential: client.credential.name, tags: client.noteTags };
}, async (_target, path, body, signal) => {
  const { code, answer } = await client!.ask({ method: body ? 'POST' : 'GET', path, body }, signal as AbortSignal);
  if (code < 200 || code >= 300) throw new Error('second-brain did not complete the request');
  return answer;
});

export async function install(server: Server): Promise<void> {
  const c = client = new BrainClient(server);
  const leaving = new WeakMap<Client, AbortController>();
  server.onDisconnect(cl => { leaving.get(cl)?.abort(); });
  server.defineCommand('brain-request', async (cl, args): Promise<CallResult> => {
    let left = leaving.get(cl);
    if (!left) leaving.set(cl, left = new AbortController());
    try { return { value: await c.ask(args.length === 1 ? args[0] : null, left.signal) }; }
    catch (e) {
      if (!(e instanceof BrainError)) throw e;
      return { error: { condition: e.condition, report: e.message, restarts: [], backtrace: [], ...(e.unknownOutcome ? { unknownOutcome: true } : {}) } };
    }
  });
  server.defineCommand('brain-note-tags', () => ({ value: c.noteTags }));
}
export async function shutdown(): Promise<void> { client?.stop(); client = null; }
export const name = 'brain';
