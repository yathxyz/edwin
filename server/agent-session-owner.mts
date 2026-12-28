/// <reference path="../src/jobs.d.ts" />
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
}
interface AgentSessionHost<Published> {
  config?: AgentHubConfig;
  http: AgentHttp;
  readCredential(): string;
  hash(text: string): string;
  onKill(fn: (id: string) => void): () => void;
  publish(view: AgentView): Promise<Published> | Published;
  locals(id: string): Json | undefined;
  updateLocals(id: string, locals: Json): void;
  notify(level: 'info' | 'error', text: string): void;
  debug?(method: string, status: number): void;
  yieldTurn(): Promise<void>;
  /** Where a running turn is listed, so list-jobs can cancel it without calling user Scheme. */
  jobs?: Pick<EdJobs, 'start' | 'closing'>;
}
export interface AgentBackend {
  readonly requestBodyLimit: number;
  request(method: AgentMethod, route: string, body?: unknown, beforeDispatch?: () => void): Promise<Json>;
  clean<T>(value: T): T;
  cleanDiagnostic(text: string): string;
  requireSession(sid: string, epoch?: number): Promise<Json>;
  open(sid: string): Promise<string>;
  promptBlocks(sid: string, seq: number, epoch: number): Promise<unknown[]>;
}
const validSid = (sid: unknown): sid is string => typeof sid === 'string' && sid.length >= 1 && sid.length <= 64 && !/[^A-Za-z0-9_-]/.test(sid);
const sidOf = (sid: unknown): string => { if (!validSid(sid)) throw new Error('Invalid agent session id'); return sid; };
const cursorOf = (n: unknown): number => {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Error('Invalid agent journal cursor');
  return n;
};
const line = (x: unknown) => (typeof x === 'string' || typeof x === 'number' ? String(x) : '').replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ');
const modelOf = (options: unknown): string => {
  if (!Array.isArray(options)) return '';
  const option = options.find(o => o && (o.category === 'model' || o.id === 'model'));
  return typeof option?.currentValue === 'string' ? option.currentValue : '';
};
const modelName = (value: unknown): string => {
  const name = line(value).replace(/\s+/g, ' ').trim();
  return name.toLowerCase() === 'unknown' ? '' : name;
};
// The session list's data: frames lay it out (scm/agent-sessions.scm). Labels are one line of at most 256 units.
const LIST = ' *Agent Session Rows*', LIST_ID = 'name:' + LIST;
const label = (x: unknown) => line(x).slice(0, 256);
/* What the signs of a row read (scm/agent-signs.scm): the last events of the agent as [AT, KIND], the oldest first. No
   words of the agent. */
const EVENTS = new Set(['prompt', 'tool_start', 'tool_end', 'tool_fail', 'permission', 'question', 'turn_end', 'subagent_start', 'subagent_end']);
const instant = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const eventsOf = (o: Json | undefined) => (Array.isArray(o?.tail) ? o.tail.slice(-32) : []).filter((e: Json | null) => instant(e?.at) && EVENTS.has(e!.kind)).map((e: Json) => [e.at, e.kind]);
/* A record as the hub gives it, in the stream and in its lists: a field that is not of the type Edwin reads counts as
   not given. */
const plain = (x: unknown): x is Json => !!x && typeof x === 'object' && !Array.isArray(x);
const isText = (x: unknown) => typeof x === 'string', isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const FIELDS: Record<string, (x: unknown) => boolean> = {
  parent: validSid, wbSession: validSid, host: isText, state: isText, createdAt: isNumber, updatedAt: isNumber, lastAt: isNumber, endedAt: isNumber,
  acp: plain, pending: plain, background: plain, status: x => plain(x) && isText(x.state),
};
function recordOf(given: Json): Json {
  const r: Json = Object.fromEntries(Object.entries(given).filter(([k, v]) => !Object.hasOwn(FIELDS, k) || FIELDS[k](v)));
  if (r.acp?.pending !== undefined) r.acp = { ...r.acp, pending: Array.isArray(r.acp.pending) ? r.acp.pending.filter((p: unknown) => plain(p) && Number.isSafeInteger(p.req)) : [] };
  return r;
}
// The tree route's query, as Workbench reads it: a field not listed here is refused before anything is sent.
const NUMBER = /^\d{1,15}$/, REVISION = /^[\x21-\x7e]{1,128}$/;
const TREE_FIELDS: Record<string, RegExp> = {
  agent: /^[A-Za-z0-9_-]{1,128}$/, around: NUMBER, node: /^[^\x00-\x1f\x7f]{1,600}$/, children: NUMBER, after: NUMBER, context: NUMBER,
  jump: /^(?:first|last|message|question|error|edit)$/, from: NUMBER, direction: /^(?:next|prev)$/,
  since: REVISION, body: NUMBER, raw: NUMBER, revision: REVISION, offset: NUMBER,
  limit: NUMBER, find: /^[^\x00-\x1f\x7f]{0,200}$/, kind: /^(?:you|agent|error|edit)$/, in: /^all$/,
  entry: NUMBER, field: /^(?:text|output)$/,
};
const TREE_BODY = 4 * 1024 * 1024;
const RESPONSE_LIMIT = 32 * 1024 * 1024, SSE_LIMIT = 1024 * 1024, READS = 4;
const REQUEST_TIMEOUT = 45000, SNAPSHOT_TIMEOUT = 40000;
const READ_WAITERS = 64, REGISTRY_LIMIT = 1024, EPOCH_READS = 3;
const REGISTRY_FULL = 'Agent hub registry exceeds the 1024-record limit';
const SSE_OVERSIZE = 'Agent hub SSE event exceeds the 1 MiB limit';
/* A start waits for the agent's setup, its options and a checkout. An unanswered one is asked for again, after STEP and then
   twice as long each time up to 30 s, until ALL is over. */
const START_TIMES = { call: 300000, step: 1000, all: 600000 }, STARTS = 64;
const TOO_OLD = 'This Workbench cannot start an agent with a task yet; nothing was started';
const retryDelay = (attempt: number) => Math.min(5000, 250 * 2 ** Math.min(attempt, 5));
interface Turns { active: number; waiters: (() => void)[] }
/** Run READ as one of the few at a time that TURNS allows: each may hold a whole response. */
async function inTurn<T>(turns: Turns, what: string, read: () => Promise<T>): Promise<T> {
  if (turns.active >= READS) {
    if (turns.waiters.length >= READ_WAITERS) throw new Error(`Agent ${what} queue at its ${READ_WAITERS}-waiter limit`);
    await new Promise<void>(resolve => turns.waiters.push(resolve));
  }
  else turns.active++;
  try { return await read(); }
  finally {
    const next = turns.waiters.shift();
    if (next) next(); else turns.active--;
  }
}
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
const treeRoute = (id: unknown, query: Json): string => {
  const fields = Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => {
    const value = String(v);
    if (!Object.hasOwn(TREE_FIELDS, k) || !TREE_FIELDS[k].test(value)) throw new Error('Invalid agent tree query');
    return `${k}=${encodeURIComponent(value)}`;
  });
  return `observed/${sidOf(id)}/tree${fields.length ? '?' + fields.join('&') : ''}`;
};
const treePath = /^observed\/[A-Za-z0-9_-]{1,64}\/tree(?:\?[a-z]+=[A-Za-z0-9_.!~*'()%-]*(?:&[a-z]+=[A-Za-z0-9_.!~*'()%-]*)*)?$/;
const epochRoute = /^sessions\/([A-Za-z0-9_-]+)\/epochs\/(\d+)(?:\/cancel|\?forget=true|\/prompt_receipts\/([A-Za-z0-9_-]{1,64}))$/;
export const isAgentLoopback = (hostname: string) => hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
type AgentHubUrl = { protocol: string; hostname: string; origin: string; pathname: string; search?: string; hash?: string; username?: string; password?: string };

/* Where an agent stands: the hub's word on a session that it runs and that ended, waits or failed, then Workbench's
   (status), then what an older one reports. SINCE is when that began. One that ended does nothing more and asks nothing. */
function standing(s: Json | undefined, o: Json | undefined): Json {
  const over = o?.endedAt != null || !!o?.endReason || o?.state === 'exited', pending = over ? undefined : o?.pending;
  const status = over && /^(?:needs_you|queued|working|waiting)$/.test(o?.status?.state) ? undefined : o?.status;
  if (s) {
    const since = s.updatedAt;
    if (s.alive === false) return { state: 'ended', since };
    if (s.acp?.pending?.length || /^waiting_/.test(s.state)) return { state: 'needs_you', since: s.acp?.pending?.[0]?.ts ?? since };
    if (pending) return { state: 'needs_you', since: pending.at ?? since };
    if (s.state === 'error') return { state: 'failed', since, reason: s.acp?.last?.error?.message };
    if (!status) return { state: s.state === 'running' ? 'working' : s.state === 'done' || s.acp?.last ? 'turn_ended' : s.kind === 'acp' ? 'idle' : 'working', since };
  }
  if (status) return { ...status, state: pending ? 'needs_you' : status.state };
  if (over) return { state: 'ended', since: o!.endedAt ?? o!.lastAt };
  if (pending || /^waiting_/.test(o?.state)) return { state: 'needs_you', since: pending?.at ?? o!.lastAt };
  const state = o?.state === 'background' ? 'waiting' : o?.state === 'done' ? 'turn_ended' : o?.state === 'error' ? 'failed' : o?.state === 'idle' ? 'idle' : 'working';
  return { state, since: o?.lastAt, reason: state === 'waiting' ? (o!.background?.agentsOnly === true ? 'its helpers' : 'a process') : undefined };
}
const tool = (t: Json | undefined) => [line(t?.name ?? t?.tool), typeof t?.input === 'string' ? t.input : ''].filter(Boolean).join(': ');
/* What the list shows of a session S of the hub, of what was reported about it (O), or of both, standing at AT. */
function rowOf(at: Json, s: Json | undefined, o: Json | undefined): Json {
  const ended = s ? s.alive === false : at.state === 'ended' || o?.endedAt != null, asks = s?.acp?.pending?.[0], wants = (asks ?? o?.pending)?.kind === 'permission', turnOver = at.state === 'done' || at.state === 'turn_ended' || at.state === 'unsaid' || at.state === 'idle';
  return {
    state: label(at.state), why: label(at.reason), place: Number.isInteger(at.place) ? at.place : 0, since: [at.since, o?.lastAt, s?.updatedAt].find(x => isNumber(x) && x > 0) ?? 0, ended,
    ask: label(asks?.title || wants && tool(o?.pending) || o?.pending?.message || tool(o?.pending)), permission: wants && !!(asks?.title || tool(o?.pending)),
    doing: label(o?.doing || tool(o?.tool) || (s?.acp?.activity === 'none' ? '' : s?.acp?.activity)), said: label(o?.lastMessage),
    // Its last turn is over and nobody has looked (the hub), or it says that it is done, or its record is not read yet.
    unread: !!o?.lost || turnOver && (s?.state === 'done' || at.state === 'done' && !ended && !o?.parent),
    number: label(o?.number ?? s?.number), name: label(s?.acp?.title || o?.title || o?.agentType || s?.sid || o?.harness), type: label(o?.agentType), task: label(o?.task),
    project: label(o?.project || (s ? s.cwd : '')), folder: label(o?.repoRoot || o?.projectRoot || o?.cwd || s?.cwd), harness: label(o?.harness || s?.acp?.agent || s?.kind), host: label(s?.host ?? o?.host),
    events: ended ? [] : eventsOf(o), end: label(o?.endReason), updated: Math.max(s?.updatedAt || 0, o?.lastAt || 0),
  };
}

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
/** A new agent asked for with TEXT as its first prompt. KEY names the request at the hub, so however often it is sent, one
    agent starts. STATE is starting, then started and, once its session has a row, listed; or failed, which is final for
    KEY; or unknown, when the hub gave no answer in time. OPEN is whether it was sent and may have acted. */
type Start = { key: string; agent: string; host: string; cwd: string; mode?: string; text: string;
  state: 'starting' | 'started' | 'listed' | 'failed' | 'unknown'; why: string; open: boolean; sid?: string; timer?: ReturnType<typeof setTimeout> };
type SessionView = { opening: number; opened: boolean };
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
  listOpened = false;
  private openingLists = 0;
  listGeneration = 0;
  listDirty = false;
  listJob?: Promise<void>;
  publications = new Map<string, Promise<Published>>();
  views = new Map<string, SessionView>();
  retries: RetryQueue = new Map();
  factRetries: RetryQueue = new Map();
  replayErrors = new Map<string, string>();
  journals: Turns = { active: 0, waiters: [] };
  histories: Turns = { active: 0, waiters: [] };
  offKill: () => void;
  transcripts = new Map<string, Transcript>();
  replaying = new Map<string, Promise<void>>();
  /** The job listing each open transcript's running turn: the prompt that started it and how to end the job. */
  private turns = new Map<string, { key: string; end: () => void }>();
  announced = new Set<string>();
  readonly startTimes = { ...START_TIMES };
  private starts = new Map<string, Start>();
  facts = new Map<string, { epoch: number; head: number; model: string }>();
  factReads = new Map<string, Promise<void>>();
  hubStatus = 'unknown';
  streamActive = false;
  /** The records from before a stream that replaces them; until its snapshot is whole, the views keep what they show. */
  private last: Pick<this, 'sessions' | 'observed'> | null = null;
  /** Sessions of the hub from before it went down, until it says whether it still has them. */
  private lost = new Map<string, Json>();
  private hubStarts = 0;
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
    } else if (method !== 'GET' || treePath.exec(route)?.[0] !== route) {
      const match = /^(?:info|stream|(?:sessions|observed)(?:\/([A-Za-z0-9_-]+)(?:\/[a-z_]+)?)?)(?:\?(?:forget=true|since=(\d+)))?$/.exec(route);
      if (!match || match[0] !== route) throw new Error('Invalid agent API route');
      if (match[1]) sidOf(match[1]);
      if (match[2]) cursorOf(Number(match[2]));
    }
    return `${this.config.url}/v1/${route}`;
  }
  async request(method: AgentMethod, route: string, body?: unknown, beforeDispatch?: () => void, dispatched?: () => void, timeoutMs = REQUEST_TIMEOUT): Promise<Json> {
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
      op = this.host.http.open(url, method, headers, data, { stream: false, timeoutMs, maxBytes: RESPONSE_LIMIT });
      dispatched?.();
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
        deadline = setTimeout(() => reject(new Error('Agent hub request deadline exceeded; a write may already have acted')), timeoutMs);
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
        if (method === 'GET' && (route === 'sessions' || route === 'observed')) {
          if (!Array.isArray(answer?.sessions)) throw new Error('Agent hub answered without a list of sessions');
          answer.sessions = answer.sessions.filter((s: Json) => validSid(route === 'sessions' ? s?.sid : s?.id)).map(recordOf);
        }
        if ((route === 'sessions' || route === 'observed') && answer?.sessions?.length > REGISTRY_LIMIT) throw new Error(REGISTRY_FULL);
        return answer;
      }
      if (route.endsWith('/config') && [404, 405, 501].includes(status)) throw new Error('This hub does not support agent config options (POST /config is unavailable)');
      if (status === 404 && /^observed\/[^/]+\/(?:tree|message|fork)/.test(route) && !/observed/.test(text))
        throw Object.assign(new Error(`This Workbench is too old to ${/\/message/.test(route) ? 'take a message for an agent' : 'give the history of an agent'}`), { status });
      const error = answer && typeof answer === 'object' ? answer : {};
      if (method !== 'GET' && status === 409 && error.code === 'stale') throw Object.assign(replaced(), { status, stale: true });
      const needsGuard = status === 400 && (epochRoute.test(route) ||
        method === 'POST' && /^sessions\/[^/]+\/(?:prompt|mode|config)$/.test(route) && body && typeof body === 'object' && 'epoch' in body);
      const hint = needsGuard ? '; the agent hub must be updated to support guarded session actions' : '';
      throw Object.assign(new Error(`Agent hub ${status}${error.code ? ' (' + line(error.code).slice(0, 128) + ')' : ''}: ${typeof error.error === 'string' ? error.error.slice(0, 1024) : 'request refused'}${hint}`), { status, code: error.code });
    } catch (e) {
      const message = String(e?.message || e), clean = this.cleanDiagnostic(message).replaceAll(token, '[redacted]');
      if (clean !== message) throw Object.assign(new Error(clean), { status: e?.status, code: e?.code, retryable: e?.retryable });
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
    return inTurn(this.journals, 'journal', async () => {
      if (this.stopped || !valid()) throw new Error('Agent view was closed; reopen it');
      const reply = await this.request('GET', `sessions/${sid}/events?since=${since}`) as TranscriptReply;
      cursorOf(reply.head); cursorOf(reply.from);
      for (const e of reply.events) cursorOf(e.seq);
      return reply;
    });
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
      this.last = this.sessions.size + this.observed.size ? { sessions: this.sessions, observed: this.observed } : null;
      this.sessions = new Map(); this.observed = new Map(); this.status = 'snapshot'; this.changed();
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
    Object.assign(this, this.known()); this.last = null; // It may have been cut off before its end.
    this.streamActive = false; this.status = `offline (${reason})`; this.changed();
    if (readyAt && Date.now() - readyAt >= 5000) this.reconnectAttempt = 0;
    const delay = Math.min(5000, Math.round(retryDelay(this.reconnectAttempt) * (0.75 + Math.random() * 0.5)));
    this.reconnectAttempt = Math.min(5, this.reconnectAttempt + 1);
    this.reconnect = setTimeout(() => void this.follow(gen), delay); unref(this.reconnect);
  }
  /** The records; what an unfinished snapshot has not named is still the last that is known. */
  known(): Pick<this, 'sessions' | 'observed'> {
    const { last, sessions, observed } = this;
    return last ? { sessions: new Map([...last.sessions, ...sessions]), observed: new Map([...last.observed, ...observed]) } : { sessions, observed };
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
    this.turn(sid);
    this.transcripts.delete(sid); this.replaying.delete(sid); this.clearRetry(this.retries, sid);
    this.replayErrors.delete(sid);
  }
  killed(id: string) {
    this.views.delete(id);
    if (id === LIST_ID) {
      this.listOpened = false; this.listGeneration++; this.listDirty = false; this.listJob = undefined;
      this.openingLists = 0;
      this.facts.clear(); this.factReads.clear();
      for (const sid of this.factRetries.keys()) this.clearRetry(this.factRetries, sid);
      return;
    }
    const transcript = /^name:\*Agent: ([A-Za-z0-9_-]{1,64})\*$/.exec(id);
    if (!transcript) return;
    const sid = transcript[1];
    this.discardTranscript(sid);
    if (!this.listOpened) this.facts.delete(sid);
  }
  event(name: string, data: Json) {
    if ((name === 'session' || name === 'gone') && !validSid(data?.sid) ||
      (name === 'observed' || name === 'observed_gone') && !validSid(data?.id)) return;
    if (name === 'session' || name === 'observed') data = recordOf(data);
    this.registryRevision++;
    // A live registry can satisfy a pending open before either fallback GET finishes.
    if (this.openingLists && this.streamActive && (name === 'session' || name === 'observed' || name === 'ready')) this.listOpened = true;
    if (name === 'hub') {
      const snapshot = this.status === 'snapshot';
      this.lost = new Map([...this.lost, ...this.known().sessions]); this.sessions.clear();
      this.hubStatus = line(data?.status); this.status = `hub ${this.hubStatus}`;
      if (this.hubStatus === 'up' && !snapshot) void this.hubReturned();
    }
    if (name === 'session') { storeRecord(this.sessions, data.sid, data); this.lost.delete(data.sid); }
    if (name === 'session') {
      const t = this.transcripts.get(data.sid), known = t?.controls().pending || [], offered = data.acp?.pending || [];
      const requestsChanged = known.length !== offered.length || known.some(p => !offered.some((q: Json) => q.req === p.req && q.kind === p.kind));
      if (t && !this.retries.has(data.sid) && (t.head !== (data.acp?.headSeq || 0) || t.epoch !== data.createdAt || requestsChanged))
        void this.replay(data.sid).catch(() => {});
      if (this.listOpened) this.scheduleFacts(data.sid);
      for (const p of data.acp?.pending || []) {
        const key = `${data.sid}/${data.createdAt}/${p.req}`;
        if (!this.announced.has(key)) {
          if (this.announced.size >= REGISTRY_LIMIT) throw new Error(REGISTRY_FULL);
          this.announced.add(key);
          this.host.notify('info', this.cleanDiagnostic(`Agent ${line(data.sid)} awaits ${line(p.kind)}: ${line(p.title).slice(0, 256)} — M-x agent-session-answer`));
        }
      }
    }
    if (name === 'gone') for (const records of [this.sessions, this.lost]) if (records.get(data.sid)?.createdAt === data.epoch) records.delete(data.sid);
    if (name === 'observed') storeRecord(this.observed, data.id, data);
    if (name === 'observed_gone') this.observed.delete(data.id);
    if (name === 'ready') { this.status = 'connected'; this.last = null; if (this.hubStatus === 'up') this.lost.clear(); }
    this.changed();
  }
  /** A hub that is up again names what it has in the stream, but not what it lacks, nor when it has named all. */
  private async hubReturned() {
    const start = ++this.hubStarts;
    const has = await this.request('GET', 'sessions').then(r => new Set(r.sessions.map((s: Json) => s.sid)), () => null);
    if (start !== this.hubStarts || this.last || this.status !== 'hub up') return;
    if (has) for (const sid of this.lost.keys()) if (!has.has(sid)) this.lost.delete(sid);
    this.status = 'connected';
    this.changed();
  }
  changed() {
    if (this.last) return;
    this.redrawList();
    for (const sid of this.transcripts.keys()) this.publishState(sid);
    if (!this.streamActive || this.status === 'connected') {
      for (const sid of this.facts.keys()) if (!this.sessions.has(sid) && !this.lost.has(sid)) this.facts.delete(sid);
      for (const key of this.announced) {
        const [sid, epoch, req] = key.split('/'), s = this.sessions.get(sid) ?? this.lost.get(sid);
        if (!s || s.createdAt !== Number(epoch) || !s.acp?.pending?.some((p: Json) => p.req === Number(req))) this.announced.delete(key);
      }
      for (const queue of [this.retries, this.factRetries])
        for (const sid of queue.keys()) if (!this.sessions.has(sid)) this.clearRetry(queue, sid);
    }
  }
  private redrawList() { if (this.listOpened && !this.last) void this.queueList().catch(() => {}); }
  scheduleFacts(sid: string) {
    const s = this.sessions.get(sid), f = this.facts.get(sid);
    if (!this.factRetries.has(sid) && s?.kind === 'acp' && (!f || f.epoch !== s.createdAt || f.head !== (s.acp?.headSeq || 0)))
      void this.refreshFacts(sid).catch(() => {});
  }
  refreshFacts(sid: string, attempt = 0): Promise<void> {
    const existing = this.factReads.get(sid); if (existing) return existing;
    if (this.factRetries.has(sid)) return Promise.resolve();
    const generation = this.listGeneration, valid = () => this.listOpened && this.listGeneration === generation;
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
        this.redrawList();
        if ((current.acp?.headSeq || 0) === f.head || current.acp?.headSeq === s.acp?.headSeq) break;
      } while (!this.stopped);
    })().catch(e => {
      const s = this.sessions.get(sid);
      if (valid() && s) {
        this.facts.set(sid, { epoch: s.createdAt, head: -1, model: `unavailable (${line(this.cleanDiagnostic(String(e.message || e))).slice(0, 512)})` });
        if (e instanceof EpochDisagreement) this.deferRead(this.factRetries, sid, attempt, () => {
          if (valid()) void this.refreshFacts(sid, attempt + 1).catch(() => {});
        });
        this.redrawList();
      }
      throw e;
    }).finally(() => { if (this.factReads.get(sid) === work) this.factReads.delete(sid); });
    this.factReads.set(sid, work); return work;
  }
  /* The sessions of the hub, those out of reach among them, and by their ids what was reported about each: one link for
     the rows and the peek. */
  private linked() {
    const known = this.known(), sessions = new Map([...this.lost, ...known.sessions]), reports = new Map<string, Json>();
    const joined = (o: Json) => { const s = sessions.get(o.wbSession); return !!s && isText(s.host) && s.host === o.host; };
    for (const o of known.observed.values()) if (joined(o)) reports.set(o.wbSession, o);
    return { known, sessions, reports, joined };
  }
  /* Hub sessions joined with what was reported about them, then the sessions only reported. PARENT is the row key of
     the agent that started this one: s:SID or o:ID. OBSERVED is the reported id of a session the hub runs. HELPER is
     ID/AGENT for the helper AGENT, as the tree calls it, of the reported session ID. */
  rows(): Json[] {
    const { known, sessions, reports, joined } = this.linked(), observed = known.observed, rows: Json[] = [];
    const ids = new Map([...observed.values()].map(o => [o.key, o.id]));
    const helper = (o: Json): string | undefined => {
      const top = `${o.host}/${o.harness}/${o.sessionId}`;
      return typeof o.key === 'string' && o.key.startsWith(top + '/') && ids.has(top) ? `${ids.get(top)}/${o.key.slice(top.length + 1)}` : undefined;
    };
    const parent = (o: Json | undefined): string | undefined => {
      if (typeof o?.parent !== 'string') return undefined;
      const p = observed.get(o.parent);
      return p && joined(p) ? 's:' + p.wbSession : 'o:' + o.parent;
    };
    for (const s of sessions.values()) {
      const o = reports.get(s.sid);
      const facts = this.facts.get(s.sid), transcript = this.transcripts.get(s.sid), offline = !known.sessions.has(s.sid);
      rows.push({ ...rowOf(offline ? { state: 'offline', since: s.updatedAt } : standing(s, o), s, o), sid: s.sid, observed: o?.id, epoch: s.createdAt, parent: parent(o),
        model: label(modelName(o?.model) || modelName(facts && facts.epoch === s.createdAt ? facts.model : '') ||
          modelName(transcript && transcript.epoch === s.createdAt ? modelOf(transcript.controls().configOptions) : '')) });
    }
    for (const o of observed.values()) if (!joined(o)) rows.push({ ...rowOf(standing(undefined, o), undefined, o), observedId: o.id, parent: parent(o), helper: helper(o), model: label(modelName(o.model)) });
    return rows;
  }
  /** What the list has no room for of the session SID of the hub, as made at EPOCH, or else of the reported one ID. Only reads. */
  async peek({ sid, epoch, id }: Json): Promise<Json> {
    const { known, sessions, reports } = this.linked(), s = sid === undefined ? undefined : sessions.get(sid), o = s ? reports.get(s.sid) : known.observed.get(id);
    if (!s && !o) throw new Error('That session is no longer listed');
    if (s && s.createdAt !== epoch) throw replaced();
    const long = (x: unknown) => typeof x === 'string' ? x.slice(0, 4096) : x == null ? '' : JSON.stringify(x, null, 1).slice(0, 4096);
    const about = { ask: long(o?.pending?.message || s?.acp?.pending?.[0]?.title), tool: label(o?.pending?.tool), input: long(o?.pending?.input),
      doing: long(o?.doing || tool(o?.tool)), said: long(o?.lastMessage), error: long(s?.acp?.last?.error?.message), messages: [] };
    if (s) {
      const reason = s.kind !== 'acp' ? 'it runs in a terminal of the hub' : s.alive === false ? 'it has ended' : !known.sessions.has(s.sid) ? 'the hub is out of reach' : '';
      return this.clean({ ...about, steerable: !reason, reason });
    }
    const number = (x: unknown) => isNumber(x) ? x : null, step = (x: unknown) => plain(x) ? { state: label(x.state), at: number(x.at) } : null;
    return this.clean({ ...about, ...await this.request('GET', `observed/${sidOf(id)}/messages`).then(r => ({ steerable: r?.steerable === true, reason: label(r?.reason),
      messages: (Array.isArray(r?.messages) ? r.messages : []).filter(plain).slice(-64).map((m: Json) => ({ id: label(m.id), text: long(m.text), at: number(m.at), takenAt: number(m.takenAt), agent: step(m.agent), parent: step(m.parent) })) }),
      e => ({ steerable: false, reason: `Workbench did not say whether messages reach it: ${e.message}` })) });
  }
  publish(name: string, mode: string, text: string, locals: Json, valid: () => boolean, patch?: TranscriptPatch): Promise<Published> {
    const id = 'name:' + name, previous = this.publications.get(id);
    const isValid = () => !this.stopped && valid(), owner = this;
    const work = (previous || Promise.resolve()).catch(() => {}).then(() => {
      if (!isValid()) throw new Error('Agent view was closed; reopen it');
      // The transcript already preserves offsets during redaction; don't rescan its full history.
      return this.host.publish({ name, mode, text: mode === 'agent-transcript-mode' ? text : this.clean(text), valid: isValid, patch,
        get locals() {
          const sid = locals.agentSession?.sid;
          return owner.clean(sid ? owner.withState(sid, locals) : locals);
        }
      });
    }).finally(() => { if (this.publications.get(id) === work) this.publications.delete(id); });
    this.publications.set(id, work); return work;
  }
  queueList(): Promise<void> {
    this.listDirty = true;
    if (this.listJob) return this.listJob;
    const generation = this.listGeneration, valid = () => this.listOpened && this.listGeneration === generation;
    const work = (async () => {
      await this.host.yieldTurn();
      while (valid() && this.listDirty && !this.stopped) {
        this.listDirty = false;
        await this.drawList(valid);
      }
    })().finally(() => { if (this.listJob === work) this.listJob = undefined; });
    this.listJob = work; return work;
  }
  async drawList(valid: () => boolean) {
    const status = this.status === 'connected' ? `${this.status} (hub ${this.hubStatus})` : this.status;
    await this.publish(LIST, 'special-mode', '', { agentRows: { status, rows: this.rows(), ...(this.config?.steer ? { offers: this.offers(), starts: this.startsShown() } : {}) } }, valid);
  }
  /** The agents the hub can start, each with its host, those of the hub's own host first, and whether it works there in a copy of
      the project: on the hub's own host, unless the hub says that it does not. */
  private offers(): Json[] {
    return [this.info, ...(Array.isArray(this.info?.hosts) ? this.info.hosts : [])].flatMap((h: Json) =>
      (Array.isArray(h?.agents) ? h.agents : []).filter((a: Json) => isText(a?.name) && isText(h.host ?? h.name)).map((a: Json) => ({ agent: a.name, host: h.host ?? h.name, copies: h === this.info && h.clones !== false }))).slice(0, 64);
  }
  private startsShown(): Json[] {
    const { sessions } = this.linked();
    for (const s of this.starts.values()) if (s.state === 'started' && sessions.has(s.sid!)) s.state = 'listed';
    return [...this.starts.values()].map(({ key, state, why, sid, text }) => ({ key, state, why: why.slice(0, 1024), sid, text: label(text) }));
  }
  /** Start an agent with TEXT as its first prompt; it goes on whoever asked is still there or not. The same KEY again changes
      nothing. INSTEAD is a start that did not come about and that this one replaces. */
  launch({ key, agent, host, cwd, mode, text, instead }: Json) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9-]{16,128}$/.test(key) || ![agent, host, cwd].every(x => typeof x === 'string' && x) || mode !== undefined && typeof mode !== 'string')
      throw new Error('A start takes a key, an agent, a host and a folder');
    if (typeof text !== 'string' || !text.trim() || byteLength(text) > 65536) throw new Error('A task is 1 to 65536 bytes and not blank');
    if (this.starts.has(key)) return;
    const over = [...this.starts.values()].filter(s => s.state === 'listed');
    if (this.starts.size - over.length >= STARTS) throw new Error(`Nothing was started: ${STARTS} starts before this one have not come about; forget some of them`);
    if (this.starts.size >= 2 * STARTS) this.starts.delete(over[0].key);
    if (typeof instead === 'string' && this.starts.get(instead)?.state === 'failed') this.starts.delete(instead);
    const s: Start = { key, agent, host, cwd, mode, text, state: 'starting', why: '', open: false };
    this.starts.set(key, s); void this.carry(s);
  }
  private startOf(key: unknown): Start {
    const s = this.starts.get(String(key));
    if (!s) throw new Error('That start is no longer known');
    return s;
  }
  /** Ask again for a start of which nothing is known, under its key. */
  relaunch(key: unknown) { const s = this.startOf(key); if (s.state === 'unknown') void this.carry(s); }
  /** What was asked for, to be changed and asked for anew. */
  startText(key: unknown): Json { const { agent, host, cwd, mode, text } = this.startOf(key); return { agent, host, cwd, mode, text }; }
  /** Take the line of a start away. That ends nothing at the hub. */
  forgetStart(key: unknown) {
    if (this.startOf(key).state === 'starting') throw new Error('The hub is still asked to start it');
    this.starts.delete(String(key)); this.redrawList();
  }
  private async carry(s: Start) {
    const { call, step, all } = this.startTimes, until = Date.now() + all, { agent, host, cwd, mode, text, key } = s;
    const settle = (state: Start['state'], why: string) => {
      s.state = state; s.why = why; this.redrawList();
      if (state === 'failed' || state === 'unknown') this.host.notify('error', `${state === 'failed' ? 'The new agent did not start' : 'Whether the new agent started is not known'}: ${why}`);
    };
    s.state = 'starting'; s.why = ''; this.redrawList();
    for (let attempt = 0; ; attempt++) {
      const open = s.open;
      try {
        const reply = await this.request('POST', 'sessions', { agent, host, cwd, ...(mode ? { config: { mode } } : {}), text, key }, undefined, () => { s.open = true; }, call);
        s.sid = sidOf(reply?.sid); s.text = label(text); return settle('started', '');
      } catch (e) {
        if (this.stopped) return;
        const why = line(this.cleanDiagnostic(String(e?.message || e))).slice(0, 1024), status = e?.status;
        // One that was sent before may have acted, whatever keeps this one from being heard.
        const unsure = status === undefined ? s.open : status === 503 || status === 504 || status === 409 && e.code === 'busy' || open && (status === 401 || status === 403);
        if (!unsure) {
          s.open = false;
          // Such a Workbench knows no `text` and refuses a body with a field that it does not know.
          return settle('failed', status === 400 && /(?:^|: )bad body$/.test(why) ? TOO_OLD : why);
        }
        if (Date.now() >= until) return settle('unknown', why);
        s.why = `No answer yet, asked again: ${why}`; this.redrawList();
      }
      await new Promise<void>(resolve => { s.timer = setTimeout(resolve, Math.min(30000, step * 2 ** Math.min(attempt, 10))); unref(s.timer); });
      if (this.stopped) return;
    }
  }
  async list() {
    this.token();
    const generation = this.listGeneration;
    const revision = this.registryRevision;
    this.openingLists++;
    const [sessions, observed] = await Promise.allSettled([this.request('GET', 'sessions'), this.request('GET', 'observed')])
      .finally(() => { if (this.listGeneration === generation) this.openingLists--; });
    if (this.listGeneration !== generation) throw new Error('Agent list was closed; reopen it');
    const liveRegistry = this.streamActive && (this.status === 'connected' || this.sessions.size > 0 || this.observed.size > 0);
    if (!liveRegistry && sessions.status === 'rejected' && observed.status === 'rejected') throw sessions.reason;
    // A snapshot begun or updated during this listing is newer, even before its ready event.
    if (!this.streamActive && revision === this.registryRevision) {
      // The one that did not come stays as it was known last.
      const known = this.known();
      this.sessions = sessions.status === 'fulfilled' ? new Map(sessions.value.sessions.map((s: Json) => [s.sid, s])) : known.sessions;
      this.observed = observed.status === 'fulfilled' ? new Map(observed.value.sessions.map((s: Json) => [s.id, s])) : known.observed;
      if (sessions.status === 'rejected' || observed.status === 'rejected') this.status = 'partial — hub or observed registry unavailable';
    }
    this.listOpened = true;
    this.changed();
    for (const sid of this.sessions.keys()) this.scheduleFacts(sid);
    await this.queueList(); return LIST_ID;
  }
  async requireSession(sid: string, epoch?: number): Promise<Json> {
    const s = await this.request('GET', 'sessions/' + sidOf(sid));
    if (s.kind !== 'acp') throw new Error('This session is not a hub-run ACP agent and cannot be steered');
    if (epoch !== undefined && (s.createdAt !== expectedEpoch(epoch) ||
      this.sessions.has(sid) && this.sessions.get(sid)!.createdAt !== epoch)) throw replaced();
    const t = this.transcripts.get(sid);
    if (t && t.epoch === s.createdAt) s.promptCapabilities ??= t.controls().promptCapabilities;
    return s;
  }
  snapshot(sid: string): Json {
    const s = this.sessions.get(sid), t = this.transcripts.get(sid), lost = this.lost.get(sid);
    // Journal data is usable only inside the current summary's incarnation.
    const view = s && s.kind === 'acp' && t && t.epoch === s.createdAt ? t.controls() : undefined;
    const pending = view?.pending.filter(p => s!.acp?.pending?.some((q: Json) => q.req === p.req && q.kind === p.kind)) || [];
    return {
      sid, bufferId: `name:*Agent: ${sid}*`, epoch: (s ?? lost)?.createdAt ?? null,
      state: s ? s.state || (s.alive ? 'running' : 'ended') : lost ? 'offline' : 'removed',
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
  async answer(sid: string, kind: 'permission' | 'elicitation', body: Json): Promise<Json> {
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
    return this.request('POST', `sessions/${sid}/${kind}`, wire);
  }
  async open(sid: string, epoch?: number): Promise<string> {
    sidOf(sid);
    if (this.observed.has(sid) && !this.sessions.has(sid)) throw new Error('This session is only reported to the hub; open its history from M-x agent-sessions or agent-find');
    const registered = this.known().sessions.has(sid), revision = this.registryRevision;
    const name = `*Agent: ${sid}*`, id = 'name:' + name;
    // Object identity is the kill/reopen generation. Each racing open owns one reservation,
    // and a successful publication keeps the view alive independently of pending callers.
    let view = this.views.get(id);
    if (!view) { view = { opening: 0, opened: false }; this.views.set(id, view); }
    view.opening++;
    const valid = () => this.views.get(id) === view;
    try {
      let s = recordOf(await this.request('GET', 'sessions/' + sid));
      if (!valid()) throw new Error('Agent view was closed; reopen it');
      const current = this.known().sessions.get(sid);
      if (registered && !current && revision !== this.registryRevision) throw new Error('Agent session was removed; refresh the sessions list');
      // A detail reply begun before a stream update cannot undo its state, removal, incarnation or head.
      if (current && (this.streamActive && revision !== this.registryRevision || current.createdAt > s.createdAt ||
        current.createdAt === s.createdAt && (current.updatedAt > s.updatedAt || (current.acp?.headSeq || 0) > (s.acp?.headSeq || 0)))) s = current;
      if (epoch !== undefined && s.createdAt !== expectedEpoch(epoch)) throw replaced();
      storeRecord(this.sessions, sid, s);
      if (s.kind === 'acp') {
        // Include rotations and a credential-file spelling split across adjacent text chunks.
        if (!this.transcripts.has(sid)) this.transcripts.set(sid, new Transcript(sid, value => this.redactText(value),
          Math.max(63, (this.config?.tokenFile.length ?? 0) - 1)));
        await this.replay(sid);
        if (epoch !== undefined && this.sessions.get(sid)?.createdAt !== epoch) throw replaced();
      } else {
        await this.publish(name, 'agent-session-mode', `# ${sid}\n\nPTY record: this HTTP API offers no terminal input.\n\n${JSON.stringify(s, null, 2)}\n`, { agentSession: { sid, observed: true, epoch: s.createdAt, spans: [] } }, valid);
      }
      if (!valid()) throw new Error('Agent view was closed; reopen it');
      view.opened = true;
      return id;
    } finally {
      if (--view.opening === 0 && !view.opened && valid()) {
        this.views.delete(id);
        this.discardTranscript(sid);
      }
    }
  }
  private treeRead(id: string, query: Json): Promise<Json> {
    const route = treeRoute(id, query);
    return inTurn(this.histories, 'history', () => this.request('GET', route));
  }
  /** The history of a reported session or of a helper of it, one bounded page of rows or search hits at a time;
      {stale} when the transcript was replaced since the page QUERY's revision names. */
  async tree(id: string, query: Json): Promise<Json> {
    const page: Json = await this.treeRead(id, query).catch(e => { if (e?.status === 409) return { stale: true }; throw e; });
    if (!page.stale && !Array.isArray(page.nodes) && !Array.isArray(page.hits)) throw new Error('Agent hub answered no page of history');
    return page;
  }
  /** One entry of a history with all its words, the same fields whichever harness wrote it. WHOLE takes in the rest of a
      long text too, up to 4 Mi units. */
  async treeEntry(id: string, query: Json, whole: boolean): Promise<Json> {
    const read = (query: Json): Promise<Json> => this.treeRead(id, query).catch(e => { if (e?.status === 409) return { stale: true }; throw e; });
    const entry = await read(query);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Agent hub answered no entry');
    for (const [field, held] of [['text', entry], ['output', entry.output]] as const) {
      while (whole && Number.isSafeInteger(held?.next) && held.text.length < TREE_BODY) {
        const more = await read({ ...query, field, offset: held.next });
        if (more.stale) return more;
        if (typeof more.text !== 'string' || more.next && !(more.next > held.next)) throw new Error('Agent hub answered no text for that entry');
        held.text += more.text; held.next = more.next;
      }
    }
    return entry;
  }
  /** Every word of one row, or the records behind it as they are stored, up to 4 Mi units. */
  async treeText(id: string, query: Json): Promise<string> {
    const parts: string[] = [];
    let size = 0;
    for (let offset: number | null = 0; offset !== null;) {
      const reply: Json = await this.treeRead(id, { ...query, offset });
      if (typeof reply.text !== 'string' || reply.next !== null && !(Number.isSafeInteger(reply.next) && reply.next > offset)) throw new Error('Agent hub answered no text for that entry');
      if ((size += reply.text.length) > TREE_BODY) { parts.push('\n[cut: the entry is longer]\n'); break; }
      parts.push(reply.text); offset = reply.next;
    }
    return parts.join('');
  }
  /** Keys of messages whose answer was lost: the same words to the same agent go under the same key, so they arrive once. */
  private unanswered = new Map<string, string>();
  async message(id: string, text: string): Promise<Json> {
    if (typeof text !== 'string' || !text.trim() || byteLength(text) > 8192) throw new Error('A message is 1 to 8192 bytes and not blank');
    return this.once(`observed/${sidOf(id)}/message`, { text }, {}, e => e.status >= 400 && e.status < 500,
      'The message may have arrived', 'sending the same words again does not send them twice');
  }
  /** SAID names the message; MORE goes with it and may differ when it is sent again. */
  private async once(route: string, said: Json, more: Json, refused: (e: Json) => boolean, unsure: string, again: string): Promise<Json> {
    const what = JSON.stringify([route, said]), key = this.unanswered.get(what) ?? crypto.randomUUID();
    // Forgetting one of these could send its words twice, so a new one is refused instead.
    if (this.unanswered.size >= REGISTRY_LIMIT && !this.unanswered.has(what)) throw new Error(`Nothing was sent: ${REGISTRY_LIMIT} messages have no answer yet`);
    try {
      const reply = await this.request('POST', route, { ...said, ...more, key }, undefined, () => { this.unanswered.set(what, key); });
      this.unanswered.delete(what); return reply;
    } catch (e) {
      if (refused(e)) this.unanswered.delete(what);
      // Neither this time nor before was it dispatched without a definite answer.
      if (!this.unanswered.has(what)) throw e;
      throw new Error(`${unsure} (${e?.message || e}); ${again}`);
    }
  }
  /** What the model had in front of it at the row QUERY.context, a page of it at a time, and whether a new session can start there. */
  async context(id: string, query: Json): Promise<Json> {
    const page: Json = await this.treeRead(id, query).catch(e => {
      throw e?.status === 400 ? new Error('Context and forks are not available yet: this Workbench is too old to give them')
        : e?.status === 409 ? new Error('This history was replaced; read it again (r)') : e;
    });
    if (!Array.isArray(page.nodes) || typeof page.fork?.possible !== 'boolean') throw new Error('Agent hub answered no context');
    return page;
  }
  /** Starts a new session after an entry, with TEXT as its prompt. Workbench answers busy while it is still starting,
      and 502 when it did not start. */
  async fork(id: string, { node, revision, text }: Json): Promise<Json> {
    if (typeof node !== 'string' || typeof revision !== 'string' || typeof text !== 'string' || !text.trim() || byteLength(text) > 65536) throw new Error('A fork takes an entry and a prompt of 1 to 65536 bytes');
    const reply = await this.once(`observed/${sidOf(id)}/fork`, { node, text }, { revision }, e => e.status >= 400 && e.status < 500 && e.code !== 'busy' || e.status === 502,
      'The fork may have started', 'sending the same words again does not start a second one');
    sidOf(reply?.sid); return reply;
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
          { agentSession: { ...view, text: undefined, patch: undefined, host: current.host } }, valid, view.patch);
        if (valid()) this.turn(sid, t);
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
          this.host.notify('error', this.clean(`Agent ${sid} journal read failed: ${report}`));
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
  /* A turn runs from a prompt in the journal until its turn_end or turn_error. While it runs, a job lists it; cancelling
     that job asks the hub once to cancel that incarnation's turn. The job ends, as done, when the turn ends, the
     transcript closes or this owner stops; shutting the jobs down cancels nothing on the hub. */
  private turn(sid: string, t?: Transcript) {
    const last = t?.journal.findLast(e => e.e === 'prompt' || e.e === 'turn_end' || e.e === 'turn_error');
    const epoch = t?.epoch, key = last?.e === 'prompt' ? `${epoch}/${last.seq}` : '', old = this.turns.get(sid);
    if (old?.key === key) return;
    old?.end(); this.turns.delete(sid);
    const jobs = this.host.jobs;
    if (!key || !jobs || !this.config?.steer || this.stopped) return;
    const ended = Promise.withResolvers<void>();
    this.turns.set(sid, { key, end: () => ended.resolve() });
    jobs.start({ name: `Agent turn ${line(sid)}`, kind: 'ai' }, ctx => {
      ctx.onCancel(async () => {
        if (jobs.closing || this.stopped) return;
        let sent = false;
        try {
          await this.requireSession(sid, epoch);
          sent = true; await this.request('POST', `sessions/${sid}/epochs/${epoch}/cancel`);
        } catch (e) {
          // A local check or a hub reply is a definite refusal; a request without a reply may have reached the hub.
          const what = !sent || typeof (e as { status?: unknown }).status === 'number' ? 'not cancelled' : 'cancel outcome unknown (it may have reached the hub)';
          this.host.notify('error', this.cleanDiagnostic(`Agent ${sid} turn ${what}: ${String((e as Error).message || e)}`).slice(0, 1024));
        }
      });
      return ended.promise;
    });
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
    for (const s of this.starts.values()) clearTimeout(s.timer);
    for (const sid of this.turns.keys()) this.turn(sid);
    for (const queue of [this.retries, this.factRetries]) for (const sid of queue.keys()) this.clearRetry(queue, sid);
    for (const req of this.requests) this.cancelHttp(req);
    this.offKill(); this.views.clear(); this.transcripts.clear();
    this.facts.clear(); this.factReads.clear(); this.announced.clear(); this.replayErrors.clear();
  }
}
export function installAgentSessionCommands<Published>(hub: AgentSessionOwner<Published>,
  cmd: (name: string, fn: (args: any[]) => unknown) => void,
  visitLocation: (s: Json, location: Json) => string | Promise<string>) {
  cmd('agent-sessions', () => hub.list());
  cmd('agent-session-open', a => hub.open(a[0], a[1]));
  cmd('agent-tree', a => hub.tree(a[0], a[1]));
  cmd('agent-tree-text', a => hub.treeText(a[0], a[1]));
  cmd('agent-tree-entry', a => hub.treeEntry(a[0], a[1], a[2] === true));
  cmd('agent-context', a => hub.context(a[0], a[1]));
  cmd('agent-peek', a => hub.peek(a[0]));
  cmd('agent-messages', a => hub.request('GET', `observed/${sidOf(a[0])}/messages`));
  cmd('agent-session-info', () => hub.request('GET', 'info'));
  cmd('agent-session-list', async () => (await hub.request('GET', 'sessions')).sessions.filter((s: Json) => s.kind === 'acp'));
  cmd('agent-session-details', async a => { await hub.open(a[0], a[1]); return hub.transcripts.get(a[0])?.controls(); });
  cmd('agent-session-state', a => hub.state(a[0]));
  cmd('agent-session-pending', () => [...hub.known().sessions.values()].flatMap(s => (s.acp?.pending || []).map((p: Json) => ({ ...p, sid: s.sid, epoch: s.createdAt }))));
  cmd('agent-session-request', a => hub.pendingRequest(a[0], a[1], a[2]));
  cmd('agent-session-location', async a => {
    const { sid, epoch, seq, location } = a[0], s = await hub.requireSession(sid, expectedEpoch(epoch));
    const t = hub.transcripts.get(sid), span = t && t.epoch === epoch ? t.render().spans.find(p => p.seq === seq && p.kind === 'tool') : undefined;
    if (!span?.locations?.some((l: Json) => JSON.stringify(l) === JSON.stringify(location))) throw new Error('Tool location is no longer available; refresh the transcript');
    if (!location || typeof location.path !== 'string') throw new Error('Tool has no file location');
    return visitLocation(s, location);
  });
  if (hub.config?.steer) {
    cmd('agent-message', a => hub.message(a[0], a[1]));
    cmd('agent-fork', a => hub.fork(a[0], a[1]));
    cmd('agent-start', a => hub.launch(a[0]));
    cmd('agent-start-again', a => hub.relaunch(a[0]));
    cmd('agent-start-text', a => hub.startText(a[0]));
    cmd('agent-start-forget', a => hub.forgetStart(a[0]));
    cmd('agent-session-start', async a => { const r = await hub.request('POST', 'sessions', a[0]); return hub.open(r.sid); });
    const action = (name: string, send: (session: string, epoch: number, body: Json) => Promise<Json>, validate?: (body: Json) => void) =>
      cmd('agent-session-' + name, async ([id, body]) => {
        const sid = sidOf(id), captured = body?.epoch;
        validate?.(body);
        await hub.requireSession(sid, captured);
        return send(`sessions/${sid}`, expectedEpoch(captured), body);
      });
    action('cancel', (s, epoch) => hub.request('POST', `${s}/epochs/${epoch}/cancel`));
    action('remove', (s, epoch) => hub.request('DELETE', `${s}/epochs/${epoch}?forget=true`));
    // The hub's revive route takes no epoch, so a replacement after requireSession could receive it.
    action('revive', () => { throw new Error('Revive is refused: the agent hub has no incarnation-guarded revive route'); });
    action('mode', (s, epoch, { modeId }) => hub.request('POST', `${s}/mode`, { modeId, epoch }), body => {
      if (typeof body?.modeId !== 'string' || !body.modeId) throw new Error('modeId must be a non-empty string');
    });
    action('config', (s, epoch, { id, value }) => hub.request('POST', `${s}/config`, { id, value, epoch }), body => {
      if (typeof body?.id !== 'string' || !body.id) throw new Error('Config id must be a non-empty string');
      if (typeof body.value !== 'string' && typeof body.value !== 'boolean') throw new Error('Config value must be a string or boolean');
    });
    for (const action of ['permission', 'elicitation'] as const) cmd('agent-session-' + action, a => hub.answer(a[0], action, a[1]));
  }
}
