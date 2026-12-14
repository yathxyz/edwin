// Host-neutral owner of the mesh HTTP agent registry, sessions and transcript presentation.
import { byteLength } from './ai-owner.mts';
import { Transcript, TranscriptPinLimitError } from './agent-transcript.mts';
import type { TranscriptPatch, TranscriptReply } from './agent-transcript.mts';

type Json = Record<string, any>; // any: verbatim hub JSON; unknown ACP variants remain inspectable
export interface AgentHubConfig { url: string; tokenFile: string; allowCleartext?: boolean; steer?: boolean }
export type AgentMethod = 'GET' | 'POST' | 'DELETE';
export interface AgentHttp {
  open(url: string, method: AgentMethod, headers: Record<string, string>, body: string | undefined,
    options: { stream: boolean; timeoutMs: number; maxBytes: number }): {
      /** Pull consecutive decoded UTF-8 chunks; null means clean EOF. */
      response: Promise<{ status: number; next(): Promise<string | null> }>;
      /** Stop I/O and settle any pending response or read. Safe after completion. */
      cancel(): void;
    };
}
export interface AgentView {
  name: string;
  mode: string;
  text: string;
  /** Read when publishing metadata: this includes the latest live session state. */
  readonly locals: Json;
  valid(): boolean;
  patch?: TranscriptPatch;
  /** The writer that alone may read this view; absent for a shared view. */
  owner?: string;
}
/** The authenticated connection a daemon command runs for. Standalone Edwin has none. */
export interface AgentCaller { writer: string; cli: boolean; live(): boolean }
export class AgentRefusal extends Error {
  readonly condition: 'not-owner' | 'stale' | 'refused';
  constructor(condition: AgentRefusal['condition'], message: string) { super(message); this.condition = condition; }
}
export const notOwner = () => new AgentRefusal('not-owner', 'not-owner: another Edwin writer owns this');
/** Mutations need a steering client whose connection was not replaced since the command began. */
export function mayDispatch(caller?: AgentCaller) {
  if (caller?.cli) throw new AgentRefusal('refused', 'Command-line clients cannot steer agent sessions');
  if (caller && !caller.live()) throw new AgentRefusal('stale', 'stale: another connection resumed this writer; reopen the frame');
}
interface AgentSessionHost<Published> {
  config?: AgentHubConfig;
  http: AgentHttp;
  readCredential(): string;
  hash(text: string): string;
  onKill(fn: (id: string) => void): () => void;
  display: { charWidth(cp: number): number; strWidth(s: string): number };
  publish(view: AgentView): Promise<Published> | Published;
  locals(id: string): Json | undefined;
  updateLocals(id: string, locals: Json): void;
  /** SID names the session the message is about; only its owner should see it. */
  notify(level: 'info' | 'error', text: string, sid?: string): void;
  debug?(method: string, status: number): void;
  yieldTurn(): Promise<void>;
}
export interface AgentBackend {
  readonly requestBodyLimit: number;
  request(method: AgentMethod, route: string, body?: unknown, beforeDispatch?: () => void): Promise<Json>;
  clean<T>(value: T): T;
  cleanDiagnostic(text: string): string;
  requireSession(sid: string, epoch?: number): Promise<Json>;
  open(sid: string): Promise<string>;
  own(sid: unknown, caller?: AgentCaller): void;
  promptBlocks(sid: string, seq: number, epoch: number): Promise<unknown[]>;
}
const validSid = (sid: unknown): sid is string => typeof sid === 'string' && sid.length >= 1 && sid.length <= 64 && !/[^A-Za-z0-9_-]/.test(sid);
const sidOf = (sid: unknown): string => { if (!validSid(sid)) throw new Error('Invalid agent session id'); return sid; };
const cursorOf = (n: unknown): number => {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('Invalid agent journal cursor');
  return n;
};
const line = (x: unknown) => String(x ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const modelOf = (options: unknown): string => {
  if (!Array.isArray(options)) return '';
  const option = options.find(o => o && (o.category === 'model' || o.id === 'model'));
  return typeof option?.currentValue === 'string' ? option.currentValue : '';
};
const modelName = (value: unknown): string => {
  const name = line(value).replace(/\s+/g, ' ').trim();
  return name.toLowerCase() === 'unknown' ? '' : name;
};
const listColumns = [
  { key: 'sid', label: 'SESSION', cap: 18 }, { key: 'waiting', label: 'WAIT', cap: 4 },
  { key: 'state', label: 'STATE', cap: 10 }, { key: 'harness', label: 'HARNESS', cap: 12 },
  { key: 'model', label: 'MODEL', cap: 20 }, { key: 'host', label: 'HOST', cap: 16 },
  { key: 'project', label: 'PROJECT', cap: 24 }, { key: 'activity', label: 'ACTIVITY', cap: 48 }
] as const;
const cell = (value: unknown, cap: number, charWidth: (cp: number) => number): string => {
  const text = line(value).replace(/\s+/g, ' ').trim();
  let width = 0, at = 0, keep = 0;
  for (const ch of text) {
    const next = width + charWidth(ch.codePointAt(0)!);
    if (next > cap) return text.slice(0, keep) + '…';
    width = next; at += ch.length;
    if (width < cap) keep = at;
  }
  return text;
};
const RESPONSE_LIMIT = 32 * 1024 * 1024, SSE_LIMIT = 1024 * 1024, JOURNAL_READS = 4;
const REQUEST_TIMEOUT = 45000, SNAPSHOT_TIMEOUT = 40000;
const JOURNAL_WAITERS = 64, REGISTRY_LIMIT = 1024, EPOCH_READS = 3;
const REGISTRY_FULL = 'Agent hub registry exceeds the 1024-record limit';
const SSE_OVERSIZE = 'Agent hub SSE event exceeds the 1 MiB limit';
const retryDelay = (attempt: number) => Math.min(5000, 250 * 2 ** Math.min(attempt, 5));
class EpochDisagreement extends Error {
  constructor() { super('Agent journal and registry epochs disagree; backing off'); }
}
function storeRecord(map: Map<string, Json>, id: string, value: Json) {
  if (map.size >= REGISTRY_LIMIT && !map.has(id)) throw new Error(REGISTRY_FULL);
  map.set(id, value);
}
const replaced = () => new Error('Agent session was replaced (stale incarnation); refresh and explicitly select it again');
const expectedEpoch = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw replaced();
  return value;
};
const epochRoute = /^sessions\/([A-Za-z0-9_-]+)\/epochs\/(\d+)(?:\/cancel|\?forget=true|\/prompt_receipts\/([A-Za-z0-9_-]{1,64}))$/;
export const isAgentLoopback = (hostname: string) => hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
type AgentHubUrl = { protocol: string; hostname: string; origin: string; pathname: string; search?: string; hash?: string; username?: string; password?: string };

export function validateAgentHub(value: unknown, parse: (raw: string) => AgentHubUrl | null, isAbsolute: (path: string) => boolean): AgentHubConfig {
  const c = value as Partial<AgentHubConfig>;
  if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).some(k => !['url', 'tokenFile', 'allowCleartext', 'steer'].includes(k))) throw new Error('Invalid agentHub configuration fields');
  if (c.steer !== undefined && typeof c.steer !== 'boolean') throw new Error('agentHub.steer must be a boolean');
  if (c.allowCleartext !== undefined && typeof c.allowCleartext !== 'boolean') throw new Error('agentHub.allowCleartext must be a boolean');
  let u: AgentHubUrl | null = null;
  try { if (typeof c.url === 'string') u = parse(c.url); } catch { /* do not expose the input URL */ }
  if (!u) throw new Error('agentHub.url must be an HTTP or HTTPS URL');
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || /[?#]/.test(c.url!)) throw new Error('agentHub.url must be HTTP or HTTPS without credentials, query or fragment');
  if (u.protocol !== 'https:' && !isAgentLoopback(u.hostname) && !c.allowCleartext) throw new Error('agentHub.url requires HTTPS outside loopback; allowCleartext is only for an encrypted private network');
  if (typeof c.tokenFile !== 'string' || !isAbsolute(c.tokenFile)) throw new Error('agentHub.tokenFile must be an absolute path');
  return { url: u.origin + u.pathname.replace(/\/$/, ''), tokenFile: c.tokenFile, allowCleartext: c.allowCleartext === true, steer: c.steer === true };
}
type RetryQueue = Map<string, ReturnType<typeof setTimeout>>;
type HttpOperation = ReturnType<AgentHttp['open']>;
const unref = (timer: ReturnType<typeof setTimeout>) => {
  const handle: unknown = timer;
  if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') handle.unref();
};
type SessionView = { opening: number; opened: boolean };
// One list per writer, so no writer sees another's sessions. Object identity is the kill/reopen generation.
type SessionList = { name: string; viewer?: string; opened: boolean; opening: number; dirty: boolean; job?: Promise<void>; expanded: boolean };
const listName = (viewer?: string) => viewer ? `*Agent Sessions ${viewer}*` : '*Agent Sessions*';
export class AgentSessionOwner<Published = void> implements AgentBackend {
  readonly requestBodyLimit = 1024 * 1024;
  readonly config: AgentHubConfig | undefined;
  sessions = new Map<string, Json>();
  observed = new Map<string, Json>();
  status: string;
  info: Json = {};
  stopped = false;
  stream: HttpOperation | null = null;
  requests = new Set<HttpOperation>();
  reconnect?: ReturnType<typeof setTimeout>;
  generation = 0;
  reconnectAttempt = 0;
  lists = new Map<string, SessionList>();
  factsGeneration = 0;
  /** Sessions started through Edwin, by the writer that started them. Others are unowned. */
  owners = new Map<string, string>();
  publications = new Map<string, Promise<Published>>();
  views = new Map<string, SessionView>();
  retries: RetryQueue = new Map();
  factRetries: RetryQueue = new Map();
  replayErrors = new Map<string, string>();
  journalActive = 0;
  journalWaiters: (() => void)[] = [];
  offKill: () => void;
  transcripts = new Map<string, Transcript>();
  replaying = new Map<string, Promise<void>>();
  openedObserved = new Set<string>();
  announced = new Set<string>();
  facts = new Map<string, { epoch: number; head: number; model: string }>();
  factReads = new Map<string, Promise<void>>();
  hubStatus = 'unknown';
  streamActive = false;
  registryRevision = 0;
  #secrets = new Set<string>();
  private readonly host: AgentSessionHost<Published>;
  constructor(host: AgentSessionHost<Published>) {
    this.host = host;
    this.config = host.config;
    this.status = this.config ? 'connecting' : 'unconfigured';
    this.offKill = host.onKill(id => this.killed(id));
  }
  clean<T>(value: T): T {
    if (typeof value === 'string') return this.redact(value, false, false) as T;
    const json = JSON.stringify(value);
    return json === undefined ? value : JSON.parse(this.redact(json, false, true)) as T;
  }
  private cleanInbound(value: Json): Json {
    // Canonical encoding ensures escaped credentials cannot bypass redaction.
    const json = JSON.stringify(value), clean = this.redact(json, true, true);
    return clean === json ? value : JSON.parse(clean);
  }
  cleanDiagnostic(text: string): string { return this.redact(text, true, false); }
  private redact(value: string, file: boolean, json: boolean): string {
    for (const token of this.#secrets) value = value.replaceAll(token, '[redacted]');
    const credential = file && this.config?.tokenFile;
    return credential ? value.replaceAll(json ? JSON.stringify(credential).slice(1, -1) : credential, '[redacted]') : value;
  }
  // Presentation offsets remain valid even when a secret only appears after text chunks are assembled.
  redactText(value: string): string {
    for (const token of this.#secrets) value = value.replaceAll(token, '[redacted]'.padEnd(token.length, ' '));
    const file = this.config?.tokenFile;
    return file ? value.replaceAll(file, '[redacted]'.padEnd(file.length, ' ').slice(0, file.length)) : value;
  }
  token(): string {
    if (!this.config) throw new Error('Agent sessions need an `agentHub` connection configured in edwind’s `edit.json`');
    let token: string; try { token = this.host.readCredential().trimEnd(); } catch { throw new Error('Agent hub token file is not readable'); }
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Agent hub token file must contain 64 lowercase hexadecimal characters');
    this.#secrets.add(token); return token;
  }
  private apiURL(method: AgentMethod, route: string): string {
    if (!this.config) throw new Error('Agent sessions need an `agentHub` connection configured in edwind’s `edit.json`');
    // Nothing in these routes can change the origin or escape the validated base path.
    // Reject raw separators, dot segments, encodings and even trailing line terminators.
    const guarded = epochRoute.exec(route);
    if (guarded && guarded[0] === route) {
      sidOf(guarded[1]); expectedEpoch(Number(guarded[2]));
      if (guarded[3] && method !== 'GET') throw new Error('Invalid agent API route');
    } else {
      const match = /^(?:info|stream|(?:sessions|observed)(?:\/([A-Za-z0-9_-]+)(?:\/[a-z_]+)?)?)(?:\?(?:forget=true|since=(\d+)))?$/.exec(route);
      if (!match || match[0] !== route) throw new Error('Invalid agent API route');
      if (match[1]) sidOf(match[1]);
      if (match[2]) cursorOf(Number(match[2]));
    }
    return `${this.config.url}/v1/${route}`;
  }
  async request(method: AgentMethod, route: string, body?: unknown, beforeDispatch?: () => void): Promise<Json> {
    const url = this.apiURL(method, route);
    if (this.stopped) throw new Error('Agent sessions are stopped');
    const token = this.token(), generation = this.generation;
    if (url.includes(token)) throw new Error('Agent hub credential cannot appear in the API URL');
    const data = body === undefined ? undefined : JSON.stringify(body), size = data === undefined ? 0 : byteLength(data);
    if (size > this.requestBodyLimit) throw new Error('Agent hub request exceeds its 1 MiB body limit');
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (data !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = String(size); }
    let op: HttpOperation | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      beforeDispatch?.(); // Persist intent only after all local preflight checks pass.
      op = this.host.http.open(url, method, headers, data, { stream: false, timeoutMs: REQUEST_TIMEOUT, maxBytes: RESPONSE_LIMIT });
      this.requests.add(op);
      const reply = op.response.then(async res => {
        const chunks: string[] = [];
        let chunk: string | null, bytes = 0;
        while ((chunk = await res.next()) !== null) {
          if ((bytes += byteLength(chunk)) > RESPONSE_LIMIT)
            throw Object.assign(new Error('Agent hub response exceeds the 32 MiB limit'), { retryable: false });
          chunks.push(chunk);
        }
        return { status: res.status, text: chunks.join('') };
      });
      const { status, text } = await Promise.race([reply, new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Agent hub request deadline exceeded; a write may already have acted')), REQUEST_TIMEOUT);
      })]);
      if (generation !== this.generation) throw new Error('Agent hub configuration changed during the request');
      this.host.debug?.(method, status);
      let answer: Json;
      try {
        const parsed = JSON.parse(text);
        // Key the original pinned request before redaction; never accept a hub-provided key.
        if (method === 'GET' && route.includes('/events?') && Array.isArray(parsed?.events))
          for (const e of parsed.events) if (e?.e === 'permission' || e?.e === 'elicitation')
            e.requestKey = this.host.hash(JSON.stringify([parsed.sid, parsed.epoch, e]));
        answer = this.cleanInbound(parsed);
      } catch { throw new Error(`Agent hub answered ${status} with invalid JSON`); }
      if (status >= 200 && status < 300) {
        if (method === 'GET' && (route === 'sessions' || route === 'observed') && Array.isArray(answer?.sessions))
          answer.sessions = answer.sessions.filter((s: Json) => validSid(route === 'sessions' ? s?.sid : s?.id));
        if ((route === 'sessions' || route === 'observed') && answer?.sessions?.length > REGISTRY_LIMIT) throw new Error(REGISTRY_FULL);
        return answer;
      }
      if (route.endsWith('/config') && [404, 405, 501].includes(status)) throw new Error('This hub does not support agent config options (POST /config is unavailable)');
      const error = answer && typeof answer === 'object' ? answer : {};
      if (method !== 'GET' && status === 409 && error.code === 'stale') throw Object.assign(replaced(), { status });
      const needsGuard = status === 400 && (epochRoute.test(route) ||
        method === 'POST' && /^sessions\/[^/]+\/(?:prompt|mode|config)$/.test(route) && body && typeof body === 'object' && 'epoch' in body);
      const hint = needsGuard ? '; the agent hub must be updated to support guarded session actions' : '';
      throw Object.assign(new Error(`Agent hub ${status}${error.code ? ' (' + line(error.code).slice(0, 128) + ')' : ''}: ${typeof error.error === 'string' ? error.error.slice(0, 1024) : 'request refused'}${hint}`), { status });
    } catch (e) {
      const message = String(e?.message || e), clean = this.cleanDiagnostic(message).replaceAll(token, '[redacted]');
      if (clean !== message) throw Object.assign(new Error(clean), { status: e?.status, retryable: e?.retryable });
      throw e;
    } finally {
      clearTimeout(deadline);
      if (op) this.cancelHttp(op);
    }
  }
  private cancelHttp(op: HttpOperation) {
    if (this.stream === op) this.stream = null;
    if (this.requests.delete(op)) op.cancel();
  }
  async readEvents(sid: string, since: number, valid: () => boolean): Promise<TranscriptReply> {
    sidOf(sid); cursorOf(since);
    if (this.journalActive >= JOURNAL_READS) {
      if (this.journalWaiters.length >= JOURNAL_WAITERS) throw new Error('Agent journal queue at its 64-waiter limit');
      await new Promise<void>(resolve => this.journalWaiters.push(resolve));
    }
    else this.journalActive++;
    try {
      if (this.stopped || !valid()) throw new Error('Agent view was closed; reopen it');
      const reply = await this.request('GET', `sessions/${sid}/events?since=${since}`) as TranscriptReply;
      cursorOf(reply.head); cursorOf(reply.from);
      for (const e of reply.events) cursorOf(e.seq);
      return reply;
    } finally {
      const next = this.journalWaiters.shift();
      if (next) next(); else this.journalActive--;
    }
  }
  start() { if (this.config && !this.stopped) void this.follow(++this.generation); }
  async follow(gen: number) {
    if (this.stopped || gen !== this.generation) return;
    let reason = 'last known records', readyAt = 0;
    let op: HttpOperation | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const info = await this.request('GET', 'info');
      if (this.stopped || gen !== this.generation) return;
      this.info = info;
      const url = this.apiURL('GET', 'stream'), token = this.token();
      if (url.includes(token)) throw new Error('Agent hub credential cannot appear in the API URL');
      op = this.host.http.open(url, 'GET', { authorization: `Bearer ${token}`, accept: 'text/event-stream' }, undefined,
        { stream: true, timeoutMs: SNAPSHOT_TIMEOUT, maxBytes: SSE_LIMIT });
      this.stream = op; this.requests.add(op);
      const current = op;
      deadline = setTimeout(() => { reason = 'initial snapshot deadline exceeded'; this.cancelHttp(current); }, SNAPSHOT_TIMEOUT);
      const res = await op.response;
      if (this.stopped || gen !== this.generation) return;
      if (res.status !== 200) throw new Error('Agent hub refused the stream');
      // Every connection is an authoritative snapshot, including observed removals while offline.
      this.streamActive = true; this.registryRevision++;
      this.sessions.clear(); this.observed.clear(); this.status = 'snapshot'; this.changed();
      let event = '', bytes = 0, chunk: string | null;
      const parts: string[] = [], data: string[] = [];
      while ((chunk = await res.next()) !== null && !this.stopped && gen === this.generation) {
        for (let at = 0; at < chunk.length;) {
          const nl = chunk.indexOf('\n', at), raw = chunk.slice(at, nl < 0 ? undefined : nl + 1);
          if ((bytes += byteLength(raw)) > SSE_LIMIT) throw new Error(SSE_OVERSIZE);
          if (nl < 0) { parts.push(raw); break; }
          at = nl + 1;
          let s = raw.slice(0, -1);
          if (parts.length) { parts.push(s); s = parts.join(''); parts.length = 0; }
          if (s.endsWith('\r')) s = s.slice(0, -1);
          if (!s) {
            if (data.length) {
              this.event(event, this.cleanInbound(JSON.parse(data.join('\n'))));
              if (event === 'ready' && !readyAt) { clearTimeout(deadline); deadline = undefined; readyAt = Date.now(); }
            }
            event = ''; data.length = 0; bytes = 0;
          } else if (s.startsWith('event:')) event = s.slice(6).trim();
          else if (s.startsWith('data:')) data.push(s.slice(5).replace(/^ /, ''));
        }
      }
    } catch (e) {
      // Never use arbitrary server or transport diagnostic text as a connection state.
      if (e?.message === REGISTRY_FULL) reason = REGISTRY_FULL;
      if (e?.message === SSE_OVERSIZE) reason = SSE_OVERSIZE;
    } finally {
      clearTimeout(deadline);
      if (op) this.cancelHttp(op);
    }
    if (this.stopped || gen !== this.generation) return;
    this.streamActive = false; this.status = `offline (${reason})`; this.changed();
    if (readyAt && Date.now() - readyAt >= 5000) this.reconnectAttempt = 0;
    const delay = Math.min(5000, Math.round(retryDelay(this.reconnectAttempt) * (0.75 + Math.random() * 0.5)));
    this.reconnectAttempt = Math.min(5, this.reconnectAttempt + 1);
    this.reconnect = setTimeout(() => void this.follow(gen), delay); unref(this.reconnect);
  }
  private clearRetry(queue: RetryQueue, sid: string) {
    clearTimeout(queue.get(sid));
    queue.delete(sid);
  }
  private deferRead(queue: RetryQueue, sid: string, attempt: number, run: () => void) {
    this.clearRetry(queue, sid);
    const timer = setTimeout(() => {
      queue.delete(sid);
      if (!this.stopped && this.sessions.has(sid)) run();
    }, retryDelay(attempt));
    unref(timer); queue.set(sid, timer);
  }
  private discardTranscript(sid: string) {
    this.transcripts.delete(sid); this.replaying.delete(sid); this.clearRetry(this.retries, sid);
    this.replayErrors.delete(sid);
  }
  killed(id: string) {
    this.views.delete(id);
    if (this.lists.delete(id)) {
      if (this.listOpen()) return;
      this.factsGeneration++; this.facts.clear(); this.factReads.clear();
      for (const sid of this.factRetries.keys()) this.clearRetry(this.factRetries, sid);
      return;
    }
    const transcript = /^name:\*Agent: ([A-Za-z0-9_-]{1,64})\*$/.exec(id);
    const observed = /^name:\*Agent Observed: ([A-Za-z0-9_-]{1,64})\*$/.exec(id);
    if (observed) this.openedObserved.delete(observed[1]);
    if (!transcript) return;
    const sid = transcript[1];
    this.discardTranscript(sid);
    if (!this.listOpen()) this.facts.delete(sid);
    for (const key of this.announced) if (key.startsWith(sid + '/')) this.announced.delete(key);
  }
  event(name: string, data: Json) {
    if ((name === 'session' || name === 'gone') && !validSid(data?.sid) ||
      (name === 'observed' || name === 'observed_gone') && !validSid(data?.id)) return;
    this.registryRevision++;
    // A live registry can satisfy a pending open before either fallback GET finishes.
    if (this.streamActive && (name === 'session' || name === 'observed' || name === 'ready'))
      for (const list of this.lists.values()) if (list.opening) list.opened = true;
    if (name === 'hub') { this.sessions.clear(); this.hubStatus = line(data.status); this.status = `hub ${this.hubStatus}`; }
    if (name === 'session') storeRecord(this.sessions, data.sid, data);
    if (name === 'session') {
      const t = this.transcripts.get(data.sid), known = t?.controls().pending || [], offered = data.acp?.pending || [];
      const requestsChanged = known.length !== offered.length || known.some(p => !offered.some((q: Json) => q.req === p.req && q.kind === p.kind));
      if (t && !this.retries.has(data.sid) && (t.head !== (data.acp?.headSeq || 0) || t.epoch !== data.createdAt || requestsChanged))
        void this.replay(data.sid).catch(() => {});
      if (this.listOpen()) this.scheduleFacts(data.sid);
      for (const p of data.acp?.pending || []) {
        const key = `${data.sid}/${data.createdAt}/${p.req}`;
        if (!this.announced.has(key)) {
          if (this.announced.size >= REGISTRY_LIMIT) throw new Error(REGISTRY_FULL);
          this.announced.add(key);
          this.host.notify('info', this.cleanDiagnostic(`Agent ${line(data.sid)} awaits ${line(p.kind)}: ${line(p.title).slice(0, 256)} — M-x agent-session-answer`), data.sid);
        }
      }
    }
    if (name === 'gone' && this.sessions.get(data.sid)?.createdAt === data.epoch) this.sessions.delete(data.sid);
    if (name === 'observed') storeRecord(this.observed, data.id, data);
    if (name === 'observed' && this.openedObserved.has(data.id)) void this.openView(data.id, undefined, true).catch(() => {});
    if (name === 'observed_gone') this.observed.delete(data.id);
    if (name === 'ready') this.status = 'connected';
    this.changed();
  }
  listOpen() { return [...this.lists.values()].some(list => list.opened); }
  redrawLists() { for (const list of this.lists.values()) if (list.opened) void this.queueList(list).catch(() => {}); }
  mine(sid: string, writer?: string) { const owner = this.owners.get(sid); return writer === undefined || owner === undefined || owner === writer; }
  own(sid: unknown, caller?: AgentCaller) { if (typeof sid === 'string' && !this.mine(sid, caller?.writer)) throw notOwner(); }
  changed() {
    this.redrawLists();
    for (const sid of this.transcripts.keys()) this.publishState(sid);
    for (const sid of this.openedObserved) this.publishState(sid);
    if (!this.streamActive || this.status === 'connected') {
      for (const sid of this.facts.keys()) if (!this.sessions.has(sid)) this.facts.delete(sid);
      for (const key of this.announced) {
        const [sid, epoch, req] = key.split('/'), s = this.sessions.get(sid);
        if (!s || s.createdAt !== Number(epoch) || !s.acp?.pending?.some((p: Json) => p.req === Number(req))) this.announced.delete(key);
      }
      for (const queue of [this.retries, this.factRetries])
        for (const sid of queue.keys()) if (!this.sessions.has(sid)) this.clearRetry(queue, sid);
    }
  }
  scheduleFacts(sid: string) {
    const s = this.sessions.get(sid), f = this.facts.get(sid);
    if (!this.factRetries.has(sid) && s?.kind === 'acp' && (!f || f.epoch !== s.createdAt || f.head !== (s.acp?.headSeq || 0)))
      void this.refreshFacts(sid).catch(() => {});
  }
  refreshFacts(sid: string, attempt = 0): Promise<void> {
    const existing = this.factReads.get(sid); if (existing) return existing;
    if (this.factRetries.has(sid)) return Promise.resolve();
    const generation = this.factsGeneration, valid = () => this.listOpen() && this.factsGeneration === generation;
    const work = (async () => {
      let mismatches = 0;
      do {
        const s = this.sessions.get(sid); if (!s || !valid()) return;
        let f = this.facts.get(sid);
        if (!f || f.epoch !== s.createdAt || f.head < 0) f = { epoch: s.createdAt, head: 0, model: '' };
        const reply = await this.readEvents(sid, f.head, valid);
        const current = this.sessions.get(sid);
        if (!valid() || !current) return;
        if (current.createdAt !== reply.epoch) {
          if (++mismatches >= EPOCH_READS) throw new EpochDisagreement();
          continue;
        }
        if (reply.reset || reply.epoch !== f.epoch) f = { epoch: reply.epoch, head: 0, model: '' };
        for (const e of reply.events) {
          if (e.sessionId) continue;
          if (Array.isArray(e.configOptions)) f.model = modelOf(e.configOptions);
          if (Array.isArray(e.update?.configOptions)) f.model = modelOf(e.update.configOptions);
        }
        f.head = reply.head; this.facts.set(sid, f);
        this.redrawLists();
        if ((current.acp?.headSeq || 0) === f.head || current.acp?.headSeq === s.acp?.headSeq) break;
      } while (!this.stopped);
    })().catch(e => {
      const s = this.sessions.get(sid);
      if (valid() && s) {
        this.facts.set(sid, { epoch: s.createdAt, head: -1, model: `unavailable (${line(this.cleanDiagnostic(String(e.message || e))).slice(0, 512)})` });
        if (e instanceof EpochDisagreement) this.deferRead(this.factRetries, sid, attempt, () => {
          if (valid()) void this.refreshFacts(sid, attempt + 1).catch(() => {});
        });
        this.redrawLists();
      }
      throw e;
    }).finally(() => { if (this.factReads.get(sid) === work) this.factReads.delete(sid); });
    this.factReads.set(sid, work); return work;
  }
  rows(viewer?: string): Json[] {
    const rows: Json[] = [], linked = new Map<string, Json>();
    for (const o of this.observed.values()) if (o.wbSession) linked.set(JSON.stringify([o.host, o.wbSession]), o);
    for (const s of this.sessions.values()) {
      if (!this.mine(s.sid, viewer)) continue;
      const o = linked.get(JSON.stringify([s.host, s.sid]));
      const facts = this.facts.get(s.sid), transcript = this.transcripts.get(s.sid);
      rows.push({ sid: s.sid, epoch: s.createdAt, state: s.state || (s.alive ? 'running' : 'ended'), harness: o?.harness || s.acp?.agent || s.kind,
        model: modelName(o?.model) || modelName(facts && facts.epoch === s.createdAt ? facts.model : '') ||
          modelName(transcript && transcript.epoch === s.createdAt ? modelOf(transcript.controls().configOptions) : ''), host: s.host, project: o?.project || s.cwd,
        activity: [s.acp?.title, s.acp?.activity, o?.tool?.name].filter(Boolean).join(' — '),
        waiting: !!(s.acp?.pending?.length || o?.pending), exited: s.alive === false, updated: s.updatedAt || 0 });
    }
    for (const o of this.observed.values()) if (this.sessions.get(o.wbSession)?.host !== o.host) rows.push({ observedId: o.id, state: o.state, harness: o.harness, model: modelName(o.model), host: o.host,
      project: o.project, activity: o.pending?.message || o.tool?.name || o.lastMessage || o.title, waiting: !!o.pending,
      exited: o.endedAt != null || !!o.endReason || o.state === 'exited', updated: o.lastAt || 0 });
    const group = (r: Json) => r.waiting ? 0 : r.exited ? 2 : 1;
    return rows.sort((a, b) => group(a) - group(b) || b.updated - a.updated || String(a.sid || a.observedId).localeCompare(String(b.sid || b.observedId)));
  }
  publish(name: string, mode: string, text: string, locals: Json, valid: () => boolean, patch?: TranscriptPatch, writer?: string): Promise<Published> {
    const id = 'name:' + name, previous = this.publications.get(id);
    const isValid = () => !this.stopped && valid(), owner = this;
    const work = (previous || Promise.resolve()).catch(() => {}).then(() => {
      if (!isValid()) throw new Error('Agent view was closed; reopen it');
      // The transcript already preserves offsets during redaction; don't rescan its full history.
      return this.host.publish({ name, mode, text: mode === 'agent-transcript-mode' ? text : this.clean(text), valid: isValid, patch, owner: writer,
        get locals() {
          const sid = locals.agentSession?.sid;
          return owner.clean(sid ? owner.withState(sid, locals) : locals);
        }
      });
    }).finally(() => { if (this.publications.get(id) === work) this.publications.delete(id); });
    this.publications.set(id, work); return work;
  }
  queueList(list: SessionList): Promise<void> {
    list.dirty = true;
    if (list.job) return list.job;
    const valid = () => list.opened && this.lists.get('name:' + list.name) === list;
    const work = (async () => {
      await this.host.yieldTurn();
      while (valid() && list.dirty && !this.stopped) {
        list.dirty = false;
        await this.drawList(list, valid);
      }
    })().finally(() => { if (list.job === work) list.job = undefined; });
    list.job = work; return work;
  }
  async drawList(list: SessionList, valid: () => boolean) {
    const { charWidth, strWidth } = this.host.display;
    const all = this.rows(list.viewer), active = all.filter(r => r.waiting || !r.exited), exitedRows = all.filter(r => !r.waiting && r.exited);
    const shown = list.expanded ? exitedRows : exitedRows.slice(0, 5);
    const rows = [...active, ...shown].map(r => ({ ...r, line: 0, cells: listColumns.map(c =>
      cell(c.key === 'sid' ? r.sid || r.observedId : c.key === 'waiting' ? r.waiting ? 'WAIT' : '' : r[c.key], c.cap, charWidth)) }));
    const columns = listColumns.map((c, i) => {
      let width = strWidth(c.label);
      for (const r of rows) width = Math.max(width, strWidth(r.cells[i]));
      return { ...c, width };
    });
    const format = (cells: string[]) => cells.map((text, i) => text + ' '.repeat(columns[i].width - strWidth(text))).join('  ');
    const status = this.status === 'connected' ? `${this.status} (hub ${this.hubStatus})` : this.status;
    const lines = [`Agent Sessions — ${status}`, format(columns.map(c => c.label))];
    const exited = { expanded: list.expanded, total: exitedRows.length, hidden: exitedRows.length - shown.length, line: null as number | null };
    for (const [index, r] of rows.entries()) {
      if (index === active.length && exitedRows.length) {
        exited.line = lines.length + 1;
        lines.push(`Exited sessions — ${shown.length} of ${exitedRows.length} shown [e / TAB: ${list.expanded ? 'show latest 5' : 'show all'}; agent-sessions-toggle-exited]`);
      }
      r.line = lines.length + 1; lines.push(format(r.cells));
    }
    await this.publish(list.name, 'agent-sessions-mode', lines.join('\n') + '\n', { agentList: { rows, columns, exited, status } }, valid, undefined, list.viewer);
  }
  async toggleExited(viewer?: string) {
    const id = 'name:' + listName(viewer), list = this.lists.get(id);
    if (!list?.opened) throw new Error('Open the agent session list first');
    list.expanded = !list.expanded;
    await this.queueList(list); return id;
  }
  async list(viewer?: string) {
    this.token();
    const name = listName(viewer), id = 'name:' + name;
    let list = this.lists.get(id);
    if (!list) this.lists.set(id, list = { name, viewer, opened: false, opening: 0, dirty: false, expanded: false });
    const revision = this.registryRevision;
    list.opening++;
    const [sessions, observed] = await Promise.allSettled([this.request('GET', 'sessions'), this.request('GET', 'observed')])
      .finally(() => { list.opening--; });
    if (this.lists.get(id) !== list) throw new Error('Agent list was closed; reopen it');
    const liveRegistry = this.streamActive && (this.status === 'connected' || this.sessions.size > 0 || this.observed.size > 0);
    if (!liveRegistry && sessions.status === 'rejected' && observed.status === 'rejected') throw sessions.reason;
    // A snapshot begun or updated during this listing is newer, even before its ready event.
    if (!this.streamActive && revision === this.registryRevision) {
      this.sessions = new Map((sessions.status === 'fulfilled' ? sessions.value.sessions || [] : []).map((s: Json) => [s.sid, s]));
      this.observed = new Map((observed.status === 'fulfilled' ? observed.value.sessions || [] : []).map((s: Json) => [s.id, s]));
      if (sessions.status === 'rejected' || observed.status === 'rejected') this.status = 'partial — hub or observed registry unavailable';
    }
    list.opened = true;
    this.changed();
    for (const sid of this.sessions.keys()) this.scheduleFacts(sid);
    await this.queueList(list); return id;
  }
  async requireSession(sid: string, epoch?: number): Promise<Json> {
    sidOf(sid); if (this.observed.has(sid) && !this.sessions.has(sid)) throw new Error('Reported session is read-only and cannot be steered');
    const s = await this.request('GET', 'sessions/' + sid);
    if (s.kind !== 'acp') throw new Error('This session is not a hub-run ACP agent and cannot be steered');
    if (epoch !== undefined && (s.createdAt !== expectedEpoch(epoch) ||
      this.sessions.has(sid) && this.sessions.get(sid)!.createdAt !== epoch)) throw replaced();
    const t = this.transcripts.get(sid);
    if (t && t.epoch === s.createdAt) s.promptCapabilities ??= t.controls().promptCapabilities;
    return s;
  }
  snapshot(sid: string): Json {
    const s = this.sessions.get(sid), observed = !s ? this.observed.get(sid) : undefined, t = this.transcripts.get(sid);
    const observedView = !s && (!!observed || this.openedObserved.has(sid));
    // Journal data is usable only inside the current summary's incarnation.
    const view = s && s.kind === 'acp' && t && t.epoch === s.createdAt ? t.controls() : undefined;
    const pending = view?.pending.filter(p => s!.acp?.pending?.some((q: Json) => q.req === p.req && q.kind === p.kind)) || [];
    return {
      sid, bufferId: `name:*Agent${observedView ? ' Observed' : ''}: ${sid}*`, epoch: s?.createdAt ?? null,
      state: s ? s.state || (s.alive ? 'running' : 'ended') : observed?.state || (observed ? 'reported' : 'removed'),
      steerable: this.config?.steer === true && !!s && s.kind === 'acp' && s.alive !== false && this.status === 'connected',
      connection: this.status, modeId: view?.modeId ?? null, modes: view?.modes ?? null,
      configOptions: view?.configOptions ?? null, usage: view?.usage ?? null, sessionInfo: view?.sessionInfo ?? null, pending
    };
  }
  withState(sid: string, locals: Json): Json {
    const state = this.snapshot(sid), session = locals.agentSession;
    return { ...locals, agentState: state, ...(session ? { agentSession: {
      ...session, pending: state.pending, modeId: state.modeId, modes: state.modes, configOptions: state.configOptions,
      usage: state.usage, sessionInfo: state.sessionInfo,
      ...(session.epoch !== state.epoch ? { resolved: [] } : {})
    } } : {}) };
  }
  publishState(sid: string) {
    const state = this.clean(this.snapshot(sid)), locals = this.host.locals(state.bufferId);
    if (!locals || JSON.stringify(state) === JSON.stringify(locals.agentState)) return;
    this.host.updateLocals(state.bufferId, this.clean(this.withState(sid, locals)));
  }
  async state(sid: string): Promise<Json> {
    sidOf(sid);
    if (this.sessions.has(sid) || !this.transcripts.has(sid)) await this.open(sid);
    return this.snapshot(sid);
  }
  async pendingRequest(sid: string, req: number, epoch: number, kind?: string): Promise<Json> {
    if (!Number.isSafeInteger(req) || req < 1) throw new Error('An exact pending request id is required');
    const s = await this.requireSession(sid, expectedEpoch(epoch));
    const offered = s.acp?.pending?.find((p: Json) => p.req === req && (!kind || p.kind === kind));
    if (!offered) throw new Error('Request is already resolved or no longer pending; refresh the session');
    // Pending requests are pinned even at the current head. Read the pin itself: the folded transcript
    // deduplicates seqs and may not yet have observed a same-incarnation journal rewind.
    const journal = await this.readEvents(sid, s.acp.headSeq, () => !this.stopped);
    if (journal.epoch !== epoch) throw replaced();
    const event = journal.events.find(e => e.seq === req && e.e === offered.kind);
    if (!event || journal.head !== s.acp.headSeq) throw new Error('Request changed or is no longer pending; refresh the session');
    return { ...event, sid, req, kind: offered.kind, epoch, status: 'pending' };
  }
  async answer(sid: string, kind: 'permission' | 'elicitation', body: Json, beforeDispatch?: () => void): Promise<Json> {
    const pending = await this.pendingRequest(sid, body?.req, body?.epoch, kind);
    if (typeof body.requestKey !== 'string' || body.requestKey !== pending.requestKey)
      throw new Error('Request changed; refresh and review its details before answering');
    if (kind === 'permission') {
      const outcome = body.outcome;
      if (!outcome || (outcome.outcome !== 'cancelled' && (outcome.outcome !== 'selected' ||
        !Array.isArray(pending.options) || !pending.options.some((option: Json) => typeof option.optionId === 'string' && option.optionId === outcome.optionId)))) {
        throw new Error('Permission outcome must select an offered option or cancel the request');
      }
    }
    const wire = { req: pending.req, epoch: pending.epoch, ...(kind === 'permission' ? { outcome: body.outcome } : { response: body.response }) };
    return this.request('POST', `sessions/${sid}/${kind}`, wire, beforeDispatch);
  }
  async open(sid: string, epoch?: number): Promise<string> {
    sidOf(sid);
    return this.openView(sid, epoch, this.observed.has(sid) && !this.sessions.has(sid));
  }
  private async openView(sid: string, epoch: number | undefined, observed: boolean): Promise<string> {
    const registered = this.sessions.has(sid), revision = this.registryRevision;
    const name = observed ? `*Agent Observed: ${sid}*` : `*Agent: ${sid}*`, id = 'name:' + name;
    // Object identity is the kill/reopen generation. Each racing open owns one reservation,
    // and a successful publication keeps the view alive independently of pending callers.
    let view = this.views.get(id);
    if (!view) { view = { opening: 0, opened: false }; this.views.set(id, view); }
    view.opening++;
    const valid = () => this.views.get(id) === view;
    try {
      let s: Json;
      try { s = await this.request('GET', (observed ? 'observed/' : 'sessions/') + sid); }
      catch (e) {
        if (observed || e.status !== 404) throw e;
        if (!valid()) throw new Error('Agent view was closed; reopen it');
        return this.openView(sid, epoch, true);
      }
      if (!valid()) throw new Error('Agent view was closed; reopen it');
      const current = observed ? this.observed.get(sid) : this.sessions.get(sid);
      if (!observed && registered && !current && revision !== this.registryRevision) throw new Error('Agent session was removed; refresh the sessions list');
      // A detail reply begun before a stream update cannot undo its state, removal, incarnation or head.
      if (current && (this.streamActive && revision !== this.registryRevision ||
        (observed ? current.lastAt > s.lastAt : current.createdAt > s.createdAt ||
        current.createdAt === s.createdAt && (current.updatedAt > s.updatedAt || (current.acp?.headSeq || 0) > (s.acp?.headSeq || 0))))) s = current;
      if (epoch !== undefined && s.createdAt !== expectedEpoch(epoch)) throw replaced();
      storeRecord(observed ? this.observed : this.sessions, sid, s);
      if (!observed && s.kind === 'acp') {
        // Include rotations and a credential-file spelling split across adjacent text chunks.
        if (!this.transcripts.has(sid)) this.transcripts.set(sid, new Transcript(sid, value => this.redactText(value),
          Math.max(63, (this.config?.tokenFile.length ?? 0) - 1)));
        await this.replay(sid);
        if (epoch !== undefined && this.sessions.get(sid)?.createdAt !== epoch) throw replaced();
      } else {
        if (observed) this.openedObserved.add(sid);
        await this.publish(name, 'agent-session-mode', `# ${sid}\n\n${observed ? 'Reported session: read-only; this hub cannot steer it. Only the reported record and bounded tail are available.\n\n' : 'PTY record: this HTTP API offers no terminal input.\n\n'}${JSON.stringify(s, null, 2)}\n`, { agentSession: { sid, observed: true, epoch: s.createdAt, spans: [] } }, valid, undefined, observed ? undefined : this.owners.get(sid));
      }
      if (!valid()) throw new Error('Agent view was closed; reopen it');
      view.opened = true;
      return id;
    } finally {
      if (--view.opening === 0 && !view.opened && valid()) {
        this.views.delete(id);
        if (observed) this.openedObserved.delete(sid); else this.discardTranscript(sid);
      }
    }
  }
  replay(sid: string, attempt = 0): Promise<void> {
    const existing = this.replaying.get(sid); if (existing) return existing;
    const t = this.transcripts.get(sid), generation = this.views.get(`name:*Agent: ${sid}*`);
    if (!t || generation === undefined) return Promise.resolve();
    const valid = () => this.views.get(`name:*Agent: ${sid}*`) === generation && this.transcripts.get(sid) === t;
    if (this.retries.has(sid)) return Promise.reject(new Error('Agent journal retry is backing off'));
    const work = (async () => {
      let mismatches = 0;
      do {
        const wanted = this.sessions.get(sid);
        if (!valid() || !wanted) return;
        if (t.epoch !== wanted.createdAt) t.reset(wanted.createdAt);
        const reply = await this.readEvents(sid, t.head, valid);
        const current = this.sessions.get(sid);
        if (!valid() || !current) return;
        if (current.createdAt !== reply.epoch) {
          if (++mismatches >= EPOCH_READS) throw new EpochDisagreement();
          continue;
        }
        t.apply(reply);
        // Only an equally current registry can declare a request absent; older/newer summaries cannot.
        if ((current.acp?.headSeq || 0) === reply.head) t.reconcilePending(current.acp?.pending || []);
        const view = t.render();
        await this.publish(`*Agent: ${sid}*`, 'agent-transcript-mode', view.text,
          { agentSession: { ...view, text: undefined, patch: undefined, host: current.host } }, valid, view.patch, this.owners.get(sid));
        const latest = this.sessions.get(sid);
        if (latest?.createdAt === t.epoch && ((latest.acp?.headSeq || 0) === t.head ||
          latest === current && current.acp?.headSeq === wanted.acp?.headSeq)) break;
      } while (!this.stopped);
      if (valid()) this.replayErrors.delete(sid);
    })().catch(e => {
      const current = this.sessions.get(sid);
      if (!this.stopped && valid() && current) {
        const report = this.cleanDiagnostic(String(e.message || e)).slice(0, 1024);
        if (e instanceof TranscriptPinLimitError) this.publishState(sid);
        if (this.replayErrors.get(sid) !== report) {
          this.replayErrors.set(sid, report);
          this.host.notify('error', this.clean(`Agent ${sid} journal read failed: ${report}`), sid);
        }
        if (e.retryable !== false && (e instanceof EpochDisagreement || t.epoch !== current.createdAt || t.head !== (current.acp?.headSeq || 0)))
          this.deferRead(this.retries, sid, attempt, () => {
            if (valid()) void this.replay(sid, attempt + 1).catch(() => {});
          });
      }
      throw e;
    }).finally(() => { if (this.replaying.get(sid) === work) this.replaying.delete(sid); });
    this.replaying.set(sid, work); return work;
  }
  async promptBlocks(sid: string, seq: number, epoch: number): Promise<unknown[]> {
    sidOf(sid);
    if (!Number.isInteger(seq) || seq < 1) throw new Error('A journal prompt sequence is required');
    await this.open(sid, expectedEpoch(epoch));
    const event = this.transcripts.get(sid)?.journal.find(e => e.seq === seq && e.e === 'prompt');
    if (!event || !Array.isArray(event.prompt)) throw new Error('That prompt is not available in the hub journal replay');
    return event.prompt;
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true; this.generation++; clearTimeout(this.reconnect);
    for (const queue of [this.retries, this.factRetries]) for (const sid of queue.keys()) this.clearRetry(queue, sid);
    for (const req of this.requests) this.cancelHttp(req);
    this.offKill(); this.views.clear(); this.lists.clear(); this.transcripts.clear(); this.openedObserved.clear();
    this.facts.clear(); this.factReads.clear(); this.announced.clear(); this.replayErrors.clear();
  }
}
export function installAgentSessionCommands<Published>(hub: AgentSessionOwner<Published>,
  cmd: (name: string, fn: (args: any[], caller?: AgentCaller) => unknown) => void,
  visitLocation: (s: Json, location: Json) => string | Promise<string>) {
  // Each command refuses another writer's session before any hub request.
  const owned = (name: string, fn: (args: any[], caller?: AgentCaller) => unknown) =>
    cmd(name, (a, caller) => { hub.own(name === 'agent-session-location' ? a[0]?.sid : a[0], caller); return fn(a, caller); });
  cmd('agent-sessions', (_, caller) => hub.list(caller?.writer));
  cmd('agent-sessions-toggle-exited', (_, caller) => hub.toggleExited(caller?.writer));
  owned('agent-session-open', a => hub.open(a[0], a[1]));
  cmd('agent-session-info', () => hub.request('GET', 'info'));
  cmd('agent-session-list', async (_, caller) => (await hub.request('GET', 'sessions')).sessions.filter((s: Json) => s.kind === 'acp' && hub.mine(s.sid, caller?.writer)));
  owned('agent-session-details', async a => { await hub.open(a[0], a[1]); return hub.transcripts.get(a[0])?.controls(); });
  owned('agent-session-state', a => hub.state(a[0]));
  cmd('agent-session-pending', (_, caller) => [...hub.sessions.values()].filter(s => hub.mine(s.sid, caller?.writer))
    .flatMap(s => (s.acp?.pending || []).map((p: Json) => ({ ...p, sid: s.sid, epoch: s.createdAt }))));
  owned('agent-session-request', a => hub.pendingRequest(a[0], a[1], a[2]));
  owned('agent-session-location', async a => {
    const { sid, epoch, seq, location } = a[0], s = await hub.requireSession(sid, expectedEpoch(epoch));
    const t = hub.transcripts.get(sid), span = t && t.epoch === epoch ? t.render().spans.find(p => p.seq === seq && p.kind === 'tool') : undefined;
    if (!span?.locations?.some((l: Json) => JSON.stringify(l) === JSON.stringify(location))) throw new Error('Tool location is no longer available; refresh the transcript');
    if (!location || typeof location.path !== 'string') throw new Error('Tool has no file location');
    return visitLocation(s, location);
  });
  if (hub.config?.steer) {
    cmd('agent-session-start', async (a, caller) => {
      mayDispatch(caller);
      const r = await hub.request('POST', 'sessions', a[0]);
      if (caller && validSid(r?.sid)) { hub.owners.set(r.sid, caller.writer); hub.redrawLists(); }
      return hub.open(r.sid);
    });
    const action = (name: string, send: (session: string, epoch: number, body: Json) => Promise<Json>, validate?: (body: Json) => void) =>
      owned('agent-session-' + name, async ([id, body], caller) => {
        const sid = sidOf(id), captured = body?.epoch;
        mayDispatch(caller);
        validate?.(body);
        await hub.requireSession(sid, captured);
        mayDispatch(caller);
        return send(`sessions/${sid}`, expectedEpoch(captured), body);
      });
    action('cancel', (s, epoch) => hub.request('POST', `${s}/epochs/${epoch}/cancel`));
    action('remove', (s, epoch) => hub.request('DELETE', `${s}/epochs/${epoch}?forget=true`));
    // Revive has no hub-side guard: a replacement after requireSession can receive this POST.
    action('revive', s => hub.request('POST', `${s}/revive`));
    action('mode', (s, epoch, { modeId }) => hub.request('POST', `${s}/mode`, { modeId, epoch }), body => {
      if (typeof body?.modeId !== 'string' || !body.modeId) throw new Error('modeId must be a non-empty string');
    });
    action('config', (s, epoch, { id, value }) => hub.request('POST', `${s}/config`, { id, value, epoch }), body => {
      if (typeof body?.id !== 'string' || !body.id) throw new Error('Config id must be a non-empty string');
      if (typeof body.value !== 'string' && typeof body.value !== 'boolean') throw new Error('Config value must be a string or boolean');
    });
    for (const action of ['permission', 'elicitation'] as const)
      owned('agent-session-' + action, (a, caller) => { mayDispatch(caller); return hub.answer(a[0], action, a[1], () => mayDispatch(caller)); });
  }
}
