// brain as edwind talks to it (docs/steps.md, "Nodes from brain" and "Tasks from brain").
//
// brainRequest is the one way a request to brain is made; the note projector (projector.mts) writes with it.
//
// The commands here are how a frame reads brain and writes its tasks and held notes: Edwin finds a node by name,
// opens it, lists what links to it, shows the agenda and writes by asking edwind, which holds the tokens,
// so no frame ever does.
//   brain-titles {q, kind?, limit?}    -> brain's GET /v1/titles answer: matching nodes and aliases
//   brain-node REF                     -> brain's GET /v1/nodes/REF answer: the node, its identifiers and its links
//   brain-agenda {from, days?}         -> brain's GET /v1/agenda answer: {from, days, overdue, dated, next}
//   brain-tasks {state?, q?, tag?, limit?, offset?} -> brain's GET /v1/tasks answer: {tasks}
//   brain-task-add FIELDS              -> brain's POST /v1/tasks answer: the new task
//   brain-task-set REF FIELDS          -> brain's PATCH /v1/tasks/REF answer: the task, and `clashes`
//   brain-note-add FIELDS              -> brain's POST /v1/nodes answer: the new held note
//   brain-note-set ID FIELDS           -> brain's PATCH /v1/nodes/ID answer: the updated held note
//   brain-journal-list {date, to?, after?, limit} -> GET /v1/journal: {entries, next_cursor}
//   brain-journal-node REF            -> GET /v1/nodes/REF, a held journal note
//   brain-journal-whoami              -> GET /v1/whoami, returning only {hiding}
//   brain-journal-add {date, tz, body, hiding_tag} -> POST /v1/journal: {id, revision}
//   brain-journal-set {id, date, required_tags, body, expect_revision} -> PATCH /v1/nodes/ID after checking the live entry
// Journal reads use the notes writer if configured, otherwise the read token. A private create checks the writer's hiding map.
//   brain-decks                        -> GET /v1/decks: {decks}
//   brain-cards                        -> every page of GET /v1/cards: {cards, truncated}
//   brain-reviews {after?, limit?}     -> one page of GET /v1/reviews: {reviews, cursor}
//   brain-reviews-add {reviews}        -> POST /v1/reviews: {reviews}, a resent one with existing: true
// Card and review reads use brain.reviewsCredential if configured, otherwise the read token; adding reviews needs
// brain.reviewsCredential. A refusal of reviews carries brain's HTTP status, and the review it names (`review N`).
//   brain-tasks-follow ON              -> with ON true, the client is told {t: 'tasks'} whenever a task changed
//                                         in brain, until it asks with another ON or disconnects (TaskFeed);
//                                         the value is whether edwind has its place in brain's feed of changes
// The four that read, and the feed, use brain.readCredential, a token brain takes on its GET routes only
// (brain's `readOnly`).
// Task writes use brain.taskCredential and send only task fields. Note writes use brain.notesCredential
// and send only note fields, with a required expect_revision on PATCH. Without a token or with brain out
// of reach the answer is brain-unavailable; refusals carry brain's own words, with a note revision conflict
// distinguished as brain-note-conflict. Every client of the socket may call these commands as the token's actor.
//
// A token is a LoadCredential file, read for each request and never logged; neither is what was asked for or
// written (R15.10). Plain http goes only to this host: loopback, or an address the request can be bound to leave
// from.
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { Credential, isLoopback, readSecret } from './models.mts';
import type { Server, Log } from './main.mts';
import type { Client } from './session.mts';
import type { CallResult } from './proto.mts';
import { MEMORY_CREATED, MEMORY_SEARCH_LIMIT, memoryNote, memoryQuery, memoryTitles } from './ai-brain-memory.mts';
import type { BrainMemoryOperation, BrainMemoryPlan, BrainMemorySignal } from './ai-brain-memory.mts';
import { TAG } from '../src/note-projector.mts';

export interface BrainAnswer { status: number; text: string; cut: boolean }
export interface BrainRequest {
  method: 'GET' | 'POST' | 'PATCH'; body?: Buffer; timeoutMs: number;
  /* X-Brain-Session: what brain records beside a write as the session it was made in. */
  session?: string;
  /* How much of the answer is kept; `cut` says there was more. */
  maxBytes: number;
  redactCredential?: boolean;
  /* Do not send if the credential has rotated since this writer's clearance check. */
  expectedToken?: string;
  /* Told the request while it is in flight and null when it is over, so its owner can abandon it. */
  track?: (req: http.ClientRequest | null) => void;
}
export function brainRequest(u: URL, credential: Credential, o: BrainRequest): Promise<BrainAnswer> {
  return new Promise((resolve, reject) => {
    /* Plain http only to this host. Off loopback, the request leaves from the address it goes to, and the
       kernel binds a socket only to an address this host holds: the check is the connection itself. */
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const local = u.protocol === 'http:' && !isLoopback(u.href);
    if (local && !net.isIP(host)) { reject(new Error(`plain http only to this host: ${host} must be one of its addresses, as a number`)); return; }
    const token = readSecret(credential);
    if (!token) { reject(new Error(`the credential ${credential.name} is not readable`)); return; }
    if (o.expectedToken !== undefined && o.expectedToken !== token) { reject(new Error('Brain credential changed; try again')); return; }
    const track = o.track || (() => {});
    const headers: Record<string, string | number> = { authorization: `Bearer ${token}` };
    if (o.body) { headers['content-type'] = 'application/json'; headers['content-length'] = o.body.length; }
    if (o.session) headers['x-brain-session'] = o.session;
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: o.method, timeout: o.timeoutMs, ...(local ? { localAddress: host } : {}), headers }, res => {
      const chunks: Buffer[] = [];
      let size = 0, cut = false;
      res.on('data', (d: Buffer) => { if (size < o.maxBytes) { chunks.push(d); size += d.length; } else cut = true; });
    res.on('end', () => {
      track(null);
      const text = Buffer.concat(chunks).subarray(0, o.maxBytes).toString();
      resolve({ status: res.statusCode || 0, text: o.redactCredential ? text.replaceAll(token, '[redacted]') : text, cut: cut || size > o.maxBytes });
    });
      res.on('error', e => { track(null); reject(e); });
    });
    track(req);
    /* SENT: the whole request, body included, was handed to the connection. Before that brain cannot hold a
       complete request (its Content-Length is not met), so it cannot have acted on it; after it, it may have. */
    let sent = false;
    req.on('finish', () => { sent = true; });
    req.on('timeout', () => req.destroy(new Error('brain did not answer in time')));
    req.on('error', (e: NodeJS.ErrnoException) => { track(null); reject(Object.assign(local && e.code === 'EADDRNOTAVAIL' ? new Error(`plain http only to this host, and ${host} is not an address of it`) : e, { sent })); });
    req.end(o.body);
  });
}

const TIMEOUT_MS = 15 * 1000;
/* A node with a long body and many links fits; an answer past this is not one a frame should be sent. */
const ANSWER_BYTES = 4 * 1024 * 1024;
const KIND = /^[a-z][a-z0-9_-]{0,40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/* The fields of a task a frame may write (brain's API §5), and those of a change to one, which may name the
   tags to add and to remove instead of all of them. */
const TASK_FIELDS = ['title', 'body', 'state', 'priority', 'due', 'scheduled', 'recur', 'tags', 'waiting_on'];
const SET_FIELDS = [...TASK_FIELDS, 'add_tags', 'remove_tags', 'base_revision'];
const NOTE_FIELDS = ['title', 'body', 'tags'];
const NO_NOTES = 'This edwind cannot write notes to brain (brain.notesCredential is not set)';
/* What brain records as the session of a write through here. */
const SESSION = 'edwind';
const NO_READ = 'This edwind has no brain to read (brain.readCredential is not set)';
const NO_REVIEWS = 'This edwind cannot write reviews to brain (brain.reviewsCredential is not set)';
/* brain-cards reads every page of cards into one reply, which goes to the client as one line (MAX_LINE, 16 MiB):
   it stops before brain's answers pass this many bytes, or after this many pages, and says it was cut. */
const CARDS_BYTES = 12 * 1024 * 1024;
const CARDS_PAGES = 250;
const REVIEWS_AT_ONCE = 500;
/* A frame loaded before brain had tags still names a scope. Dropping it would add the task open to every client
   of brain where its user meant it kept, so the write is refused. */
const NO_SCOPE = 'brain has no scopes any more, and this frame still names one: reload it';
const failed = (condition: string, report: string): CallResult => ({ error: { condition, report, restarts: [], backtrace: [] } });
/* A write sent to brain whose answer says nothing of whether brain committed it. */
const unknownIf = (sent: boolean, r: CallResult): CallResult => { if (sent && r.error) r.error.unknownOutcome = true; return r; };
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const heldNote = (n: unknown): n is Record<string, unknown> =>
  isObj(n) && n.kind === 'note' && !(isObj(n.props) && Object.hasOwn(n.props, 'sources'));
const within = (x: unknown, lo: number, hi: number): number | null => (Number.isInteger(x) ? Math.max(lo, Math.min(hi, x as number)) : null);
const only = (a: Record<string, unknown>, names: string[]) => { const o: Record<string, unknown> = {}; for (const k of names) if (Object.hasOwn(a, k)) o[k] = a[k]; return o; };
const controls = /[\x00-\x1f\x7f]/;
const journalDay = (v: unknown): v is string => {
  if (typeof v !== 'string' || v.length !== 10 || !DAY.test(v) || v.startsWith('0000')) return false;
  const d = new Date(v + 'T00:00:00Z');
  return Number.isFinite(d.getTime()) && d.toISOString().startsWith(v);
};
const journalZone = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^[A-Za-z][A-Za-z0-9._+/-]*$/.test(v) || v.length > 255) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: v }); return true; } catch { return false; }
};
const journalFields = (v: unknown, allowed: readonly string[]): v is Record<string, unknown> =>
  isObj(v) && Object.keys(v).every(k => allowed.includes(k));
const nodeId = (v: unknown): v is string => typeof v === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(v);
const validRevision = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const updateReceipt = (v: unknown, id: string, base: number): v is { id: string; revision: number } =>
  isObj(v) && v.id === id && validRevision(v.revision) && v.revision > base;
const journalRecord = (n: unknown, id: string, date: string): n is { body: string; tags: string[]; revision: number; props: { journal: { tz: string } } } =>
  heldNote(n) && n.id === id && isObj(n.props) && isObj(n.props.journal) && n.props.journal.date === date &&
  typeof n.props.journal.tz === 'string' && !!n.props.journal.tz && typeof n.title === 'string' && typeof n.body === 'string' &&
  validRevision(n.revision) && Array.isArray(n.tags) && n.tags.every(t => typeof t === 'string');
const unconfirmedCreate = () => failed('brain-journal-unconfirmed', 'Journal entry may be open. Check the entry in Brain before saving again.');

/* brain's feed of changes (GET /v1/changes), followed for the clients that asked (brain-tasks-follow): one
   follower for all of them, which runs from the first to ask until the last one stops or disconnects. It takes
   its place at the end of the feed (`after=now`) and then asks what changed since, of the tasks only, in a
   request brain holds open until something did or FEED_WAIT_S passed. A watcher is told that tasks changed,
   and nothing of which or how: it asks brain again for what it shows. */
const FEED_WAIT_S = 50;
/* brain answers a held request by FEED_WAIT_S; one it has not answered this long after is lost. */
const FEED_TIMEOUT_MS = (FEED_WAIT_S + 15) * 1000;
/* Between the starts of two requests, whatever brain answered; doubled while brain cannot answer, up to the cap. */
const FEED_GAP_MS = 1000;
const FEED_BACKOFF_MAX_MS = 60 * 1000;
export class TaskFeed {
  declare log: Log; declare base: URL; declare credential: Credential;
  declare watchers: Set<Client>;
  /* The follower that may go on is the one started with this number. */
  declare run: number;
  /* Over once the follower has asked for its place, whatever brain said; null while none runs. */
  declare first: Promise<void> | null;
  /* brain's cursor: where the next request starts. null without a place in the feed. */
  declare cursor: string | null;
  declare req: http.ClientRequest | null;
  declare timer: NodeJS.Timeout | undefined;
  declare wake: (() => void) | null;
  constructor(log: Log, base: URL, credential: Credential) {
    this.log = log; this.base = base; this.credential = credential;
    this.watchers = new Set(); this.run = 0; this.first = null; this.cursor = null; this.req = null; this.wake = null;
  }
  /* CLIENT watches from now. The answer is whether the feed has its place: what changes after it is told. When
     it has none yet, the client is told once brain answers, since something may have changed meanwhile. */
  async follow(client: Client): Promise<boolean> {
    this.watchers.add(client);
    if (!this.first) { const run = ++this.run; this.first = new Promise(placed => { void this.loop(run, placed); }); }
    await this.first;
    return this.cursor !== null && this.watchers.has(client);
  }
  leave(client: Client) { if (this.watchers.delete(client) && !this.watchers.size) this.halt(); }
  /* End the follower: the request brain holds is dropped, and a wait between two is over. */
  halt() {
    this.run++; this.first = null; this.cursor = null;
    if (this.req) this.req.destroy(); this.req = null;
    clearTimeout(this.timer);
    const wake = this.wake; this.wake = null; if (wake) wake();
  }
  stop() { this.watchers.clear(); this.halt(); }
  async loop(run: number, placed: () => void) {
    const live = () => run === this.run;
    /* WAIT is how long brain is left alone after an answer that was not one. MISSED: brain did not answer
       for a while, so a change may have gone by unseen, here without a place in the feed or by a watcher
       whose own question brain did not answer either. */
    let wait = 0, failing = false, missed = false;
    try {
      while (live()) {
        const t = Date.now(), u = new URL('v1/changes', this.base), held = this.cursor !== null;
        for (const [k, v] of Object.entries(held ? { after: this.cursor!, kind: 'task', limit: '200', wait: String(FEED_WAIT_S) } : { after: 'now' })) u.searchParams.set(k, v);
        let a: BrainAnswer | null = null, error = '';
        try {
          a = await brainRequest(u, this.credential, { method: 'GET', timeoutMs: held ? FEED_TIMEOUT_MS : TIMEOUT_MS, maxBytes: ANSWER_BYTES,
            track: r => { if (live()) this.req = r; } });
        } catch (e) { error = String((e as Error).message || e); }
        if (!live()) return;
        let answer: unknown = null;
        if (a && !a.cut) try { answer = JSON.parse(a.text); } catch (e) { /* not brain's JSON */ }
        if (a && a.status === 200 && isObj(answer) && typeof answer.cursor === 'string' && Array.isArray(answer.changes)) {
          /* The log has that the feed was asked and how it went, never what changed. The first answer after
             some that were not is in a log that leaves debug lines out, so it shows when brain was back. */
          this.log[failing ? 'info' : 'debug']('brain-read', { what: 'changes', status: a.status, ms: Date.now() - t });
          this.cursor = answer.cursor;
          if (answer.changes.length || missed) for (const w of this.watchers) w.send({ t: 'tasks' });
          wait = 0; failing = false; missed = false;
        } else {
          /* Said once for as long as it lasts. */
          if (!failing) this.log.warn('brain-read', a ? { what: 'changes', status: a.status, cut: a.cut } : { what: 'changes', error });
          failing = true;
          /* A brain that is away or failing takes the same cursor when it is back, and answers with what
             changed meanwhile. One that refuses the request, or answers something else, is asked for a new place. */
          if (a && a.status < 500) this.cursor = null;
          missed = true;
          wait = Math.min(FEED_BACKOFF_MAX_MS, wait ? wait * 2 : FEED_GAP_MS);
        }
        placed();
        const pause = Math.max(wait, FEED_GAP_MS - (Date.now() - t));
        if (pause > 0) await new Promise<void>(r => { this.wake = r; this.timer = setTimeout(r, pause); this.timer.unref(); });
      }
    } finally { placed(); }
  }
}

export class BrainClient {
  declare log: Log; declare base: URL; declare read: Credential | null; declare write: Credential | null;
  declare notes: Credential | null; declare reviews: Credential | null; declare noteTags: string[];
  declare open: Set<http.ClientRequest>;
  private readonly creatingJournalDays = new Set<string>();
  declare feed: TaskFeed | null;
  constructor(server: Server) {
    const cfg = server.cfg.brain;
    this.log = server.log; this.open = new Set();
    this.base = new URL(cfg ? (cfg.url.endsWith('/') ? cfg.url : cfg.url + '/') : 'http://localhost/');
    this.read = cfg && cfg.readCredential ? new Credential(cfg.readCredential, this.base.origin) : null;
    this.write = cfg && cfg.taskCredential ? new Credential(cfg.taskCredential, this.base.origin) : null;
    this.notes = cfg && cfg.notesCredential ? new Credential(cfg.notesCredential, this.base.origin) : null;
    this.reviews = cfg && cfg.reviewsCredential ? new Credential(cfg.reviewsCredential, this.base.origin) : null;
    this.noteTags = cfg?.noteTags ?? [];
    this.feed = this.read ? new TaskFeed(this.log, this.base, this.read) : null;
  }
  /* One request to brain and its answer as a command's result. WHAT names it in the log, which holds neither
     the route's query nor the body. */
  async ask(what: string, credential: Credential, method: 'GET' | 'POST' | 'PATCH', route: string, query: Record<string, string>,
    body?: Record<string, unknown>, signal?: BrainMemorySignal, expectedToken?: string): Promise<CallResult> {
    signal?.throwIfAborted();
    const u = new URL(route, this.base);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    const event = method === 'GET' ? 'brain-read' : 'brain-write', t = Date.now();
    let mine: http.ClientRequest | null = null;
    const journal = what.startsWith('journal-');
    const abort = () => mine?.destroy();
    signal?.addEventListener('abort', abort, { once: true });
    let a: BrainAnswer;
    try {
      a = await brainRequest(u, credential, { method, timeoutMs: TIMEOUT_MS, maxBytes: ANSWER_BYTES,
        redactCredential: signal !== undefined, expectedToken,
        ...(body ? { body: Buffer.from(JSON.stringify(body)), session: SESSION } : {}),
        track: r => { if (r) { mine = r; this.open.add(r); } else if (mine) this.open.delete(mine); } });
    } catch (e) {
      if (journal) {
        this.log.warn(event, { what });
        return failed('brain-unavailable', 'Could not complete the Brain journal request. Check the connection and journal credential.');
      }
      this.log.warn(event, { what, error: String((e as Error).message || e) });
      return unknownIf(method !== 'GET' && (e as { sent?: boolean }).sent === true, failed('brain-unavailable', `brain cannot be reached: ${(e as Error).message || e}`));
    }
    finally { signal?.removeEventListener('abort', abort); }
    this.log.debug(event, { what, status: a.status, ms: Date.now() - t });
    if (a.status === 404 && (what === 'journal-list' || what === 'journal-add'))
      return failed('brain-refused', 'This Brain has no journal yet');
    // Error pages can quote the submitted body. Do not copy them to the frame's message history.
    if (what === 'journal-set' && a.status === 409) return failed('brain-note-conflict', 'Brain journal changed (stale revision)');
    if (journal && a.status >= 400 && a.status < 500)
      return failed('brain-refused', `Brain refused the journal request (HTTP ${a.status}).`);
    let answer: unknown = null;
    if (!a.cut) try { answer = JSON.parse(a.text); } catch (e) { /* not brain's JSON */ }
    if (a.status >= 200 && a.status < 300 && answer && typeof answer === 'object') return { value: answer };
    const said = answer && typeof answer === 'object' && typeof (answer as { error?: unknown }).error === 'string' ? (answer as { error: string }).error : null;
    /* A review client drops the review brain names and sends the rest again, so it is told which and how. */
    const withStatus = (r: CallResult): CallResult => {
      if (r.error && what.startsWith('reviews')) {
        r.error.status = a.status;
        const n = said && /^review (\d+): /.exec(said);
        if (n) r.error.review = Number(n[1]);
      }
      return r;
    };
    if (said && a.status >= 400 && a.status < 500) return withStatus(failed(what === 'note-set' && a.status === 409 ? 'brain-note-conflict' : 'brain-refused', `brain: ${said}`));
    this.log.warn(event, { what, status: a.status, cut: a.cut });
    // A cut or unreadable success may have committed, as may a 5xx from brain or a proxy before it; a redirect
    // this client does not follow, or a refusal, did not.
    return withStatus(unknownIf(method !== 'GET' && !journal && (a.cut || a.status >= 500 || a.status >= 200 && a.status < 300),
      failed('brain-unavailable', a.cut ? 'brain\'s answer is too long to show' : `brain answered ${a.status}`)));
  }
  get(what: string, route: string, query: Record<string, string>): Promise<CallResult> {
    if (!this.read) return Promise.resolve(failed('brain-unavailable', NO_READ));
    return this.ask(what, this.read, 'GET', route, query);
  }
  put(what: string, method: 'POST' | 'PATCH', route: string, body: Record<string, unknown>): Promise<CallResult> {
    if (!this.write) return Promise.resolve(failed('brain-unavailable', 'This edwind cannot write tasks to brain (brain.taskCredential is not set)'));
    return this.ask(what, this.write, method, route, {}, body);
  }
  titles(a: Record<string, unknown>): Promise<CallResult> {
    const q = typeof a.q === 'string' ? a.q.slice(0, 200) : '';
    const query: Record<string, string> = { q, limit: String(within(a.limit, 1, 200) ?? 50) };
    if (typeof a.kind === 'string' && KIND.test(a.kind)) query.kind = a.kind;
    return this.get('titles', 'v1/titles', query);
  }
  async node(ref: unknown): Promise<CallResult> {
    if (typeof ref !== 'string' || !ref.trim() || ref.length > 300) return failed('wrong-type-argument', 'brain-node: a node id or scheme:value');
    return this.get('node', 'v1/nodes/' + encodeURIComponent(ref.trim()), {});
  }
  async agenda(a: Record<string, unknown>): Promise<CallResult> {
    if (typeof a.from !== 'string' || !DAY.test(a.from)) return failed('wrong-type-argument', 'brain-agenda: from is a day, as 2026-10-20');
    return this.get('agenda', 'v1/agenda', { from: a.from, days: String(within(a.days, 1, 366) ?? 7) });
  }
  /* A filter that is not one is refused, not left out: without it brain would answer for other tasks. */
  async tasks(a: Record<string, unknown>): Promise<CallResult> {
    const query: Record<string, string> = { limit: String(within(a.limit, 1, 200) ?? 100), offset: String(within(a.offset, 0, 1e9) ?? 0) };
    for (const [k, ok] of [['state', /^[a-z,]{1,80}$/], ['q', /^[^]{1,200}$/], ['tag', /^[^\s,]{1,64}$/]] as [string, RegExp][]) {
      const v = a[k];
      if (v === undefined || v === null || v === false) continue;
      if (typeof v !== 'string' || !ok.test(v)) return failed('wrong-type-argument', `brain-tasks: ${k} is not one brain takes`);
      query[k] = v;
    }
    return this.get('tasks', 'v1/tasks', query);
  }
  async taskAdd(fields: unknown): Promise<CallResult> {
    if (!isObj(fields) || typeof fields.title !== 'string' || !fields.title.trim()) return failed('wrong-type-argument', 'brain-task-add: the fields of a task, with a title');
    if (Object.hasOwn(fields, 'scope')) return failed('wrong-type-argument', NO_SCOPE);
    return this.put('task-add', 'POST', 'v1/tasks', only(fields, TASK_FIELDS));
  }
  async taskSet(ref: unknown, fields: unknown): Promise<CallResult> {
    if (typeof ref !== 'string' || !ref.trim() || ref.length > 300) return failed('wrong-type-argument', 'brain-task-set: a task, as its id or task:N');
    if (!isObj(fields)) return failed('wrong-type-argument', 'brain-task-set: the fields to change');
    if (Object.hasOwn(fields, 'scope')) return failed('wrong-type-argument', NO_SCOPE);
    return this.put('task-set', 'PATCH', 'v1/tasks/' + encodeURIComponent(ref.trim()), only(fields, SET_FIELDS));
  }
  async noteAdd(fields: unknown): Promise<CallResult> {
    if (!this.notes) return failed('brain-unavailable', NO_NOTES);
    if (!isObj(fields) || typeof fields.title !== 'string' || !fields.title.trim() || typeof fields.body !== 'string')
      return failed('wrong-type-argument', 'brain-note-add: a note title and Markdown body');
    return this.ask('note-add', this.notes, 'POST', 'v1/nodes', {}, { kind: 'note', tags: this.noteTags, ...only(fields, NOTE_FIELDS) });
  }
  /* A distinct operation: an older daemon must refuse, never ignore a copy's clearance check.
     Use the destination writer (not necessarily the journal reader) for both requests. */
  async journalCopy(kind: unknown, fields: unknown, required: unknown): Promise<CallResult> {
    if ((kind !== 'note' && kind !== 'task') || !journalFields(fields, kind === 'note' ? NOTE_FIELDS : TASK_FIELDS)
      || typeof fields.title !== 'string' || !fields.title.trim() || (kind === 'note' && typeof fields.body !== 'string')
      || !Array.isArray(required) || !required.every(t => typeof t === 'string' && TAG.test(t) && !controls.test(t))
      || (fields.tags !== undefined && (!Array.isArray(fields.tags) || !fields.tags.every(t => typeof t === 'string'))))
      return failed('wrong-type-argument', 'Invalid journal copy');
    const writer = kind === 'note' ? this.notes : this.write, token = writer && readSecret(writer);
    if (!writer || !token) return failed('brain-unavailable', 'The journal copy writer is not configured');
    if (required.length) {
      const { value } = await this.journalWhoami(token, writer);
      const hiding = isObj(value) && value.hiding;
      if (!isObj(hiding) || !required.every(t => Object.hasOwn(hiding, t)))
        return failed('brain-copy-clearance', 'The destination cannot confirm the required hiding tags');
    }
    const tags = [...new Set([...(kind === 'note' ? this.noteTags : []), ...(fields.tags as string[] | undefined ?? []), ...required])];
    const created = await this.ask('journal-copy-add', writer, 'POST', kind === 'note' ? 'v1/nodes' : 'v1/tasks', {},
      { ...(kind === 'note' ? { kind } : {}), ...fields, tags }, undefined, token);
    if (created.error) return created;
    const receipt = created.value;
    const unconfirmed = () => failed('brain-copy-unconfirmed', 'The new record or its hiding tags could not be confirmed; it may be open.');
    if (!isObj(receipt) || !nodeId(receipt.id) || !validRevision(receipt.revision)) return unconfirmed();
    let applied = receipt.tags;
    if (!Object.hasOwn(receipt, 'tags')) {
      // Use the writer that issued the POST. Never return an unrelated record's private contents.
      const { value: n } = await this.ask('journal-copy-check', writer, 'GET', 'v1/nodes/' + receipt.id, {}, undefined, undefined, token);
      if (!isObj(n) || n.id !== receipt.id || n.revision !== receipt.revision || n.kind !== kind || n.title !== fields.title ||
        (fields.body !== undefined && n.body !== fields.body)) return unconfirmed();
      applied = n.tags;
    }
    if (!Array.isArray(applied) || !applied.every(t => typeof t === 'string') || !required.every(t => applied.includes(t))) return unconfirmed();
    return { value: { id: receipt.id, revision: receipt.revision, tags: applied } };
  }
  async noteSet(id: unknown, fields: unknown): Promise<CallResult> {
    if (!this.notes) return failed('brain-unavailable', NO_NOTES);
    if (!nodeId(id))
      return failed('wrong-type-argument', 'brain-note-set: a full node id');
    if (!isObj(fields) || !validRevision(fields.expect_revision))
      return failed('wrong-type-argument', 'brain-note-set: note fields with a positive expect_revision');
    const route = 'v1/nodes/' + id;
    // Do not trust a frame to identify a held note. Only the guarded PATCH may change what we read.
    const r = await this.ask('note-target', this.notes, 'GET', route, {});
    if (r.error) return r;
    if (!heldNote(r.value) || r.value.id !== id) return failed('brain-refused', 'Only notes held in brain can be saved here');
    if (isObj(r.value.props) && Object.hasOwn(r.value.props, 'journal'))
      return failed('brain-refused', 'Save journal entries through the journal command');
    const saved = await this.ask('note-set', this.notes, 'PATCH', route, {}, { ...only(fields, NOTE_FIELDS), expect_revision: fields.expect_revision });
    if (saved.error?.condition === 'brain-note-conflict') {
      const current = await this.ask('note-target', this.notes, 'GET', route, {});
      const n = current.value;
      if (heldNote(n) && n.id === id && !(isObj(n.props) && Object.hasOwn(n.props, 'journal')))
        saved.error.currentBody = typeof n.body === 'string' ? n.body : '';
    }
    if (!saved.error && !updateReceipt(saved.value, id, fields.expect_revision))
      return unknownIf(true, failed('brain-unavailable', 'Brain did not confirm the requested note update; check the note before retrying'));
    return saved;
  }
  async journalList(a: unknown): Promise<CallResult> {
    const reader = this.notes ?? this.read;
    if (!reader) return failed('brain-unavailable', NO_READ);
    if (!journalFields(a, ['date', 'to', 'after', 'limit']) || !journalDay(a.date)
      || (a.to !== undefined && (!journalDay(a.to) || a.to < a.date))
      || (a.after !== undefined && (typeof a.after !== 'string' || !a.after.trim() || a.after.length > 8192 || controls.test(a.after)))
      || typeof a.limit !== 'number' || !Number.isInteger(a.limit) || a.limit < 1 || a.limit > 200)
      return failed('wrong-type-argument', 'brain-journal-list: a date, optional inclusive end date and cursor, and a limit of 1–200');
    const query: Record<string, string> = { date: a.date, limit: String(a.limit) };
    if (a.to !== undefined) query.to = a.to;
    if (a.after !== undefined) query.after = a.after;
    return this.ask('journal-list', reader, 'GET', 'v1/journal', query);
  }
  async journalNode(ref: unknown): Promise<CallResult> {
    const reader = this.notes ?? this.read;
    if (!reader) return failed('brain-unavailable', NO_READ);
    if (typeof ref !== 'string' || !ref.trim() || ref.length > 300 || !ref.isWellFormed() || controls.test(ref)
      || ref === '.' || ref === '..')
      return failed('wrong-type-argument', 'brain-journal-node: a node id or scheme:value');
    const r = await this.ask('journal-node', reader, 'GET', 'v1/nodes/' + encodeURIComponent(ref), {});
    if (r.error) return r;
    const n = r.value;
    return heldNote(n) && isObj(n.props) && isObj(n.props.journal) ? r
      : failed('brain-refused', 'Only held journal notes can be opened here');
  }
  async journalWhoami(expectedToken?: string, reader = this.notes ?? this.read): Promise<CallResult> {
    if (!reader) return failed('brain-unavailable', NO_READ);
    const r = await this.ask('journal-whoami', reader, 'GET', 'v1/whoami', {}, undefined, undefined, expectedToken);
    if (r.error) return r;
    if (!isObj(r.value) || !isObj(r.value.hiding) || !Object.values(r.value.hiding).every(v => typeof v === 'string'))
      return failed('brain-refused', 'Brain did not report this journal writer’s hiding tags');
    return { value: { hiding: r.value.hiding } };
  }
  async journalSet(a: unknown): Promise<CallResult> {
    const notes = this.notes;
    if (!notes) return failed('brain-unavailable', NO_NOTES);
    if (!journalFields(a, ['id', 'date', 'body', 'expect_revision', 'required_tags']) || !nodeId(a.id) || !journalDay(a.date) ||
        typeof a.body !== 'string' || a.body.includes('\0') || !validRevision(a.expect_revision) || !Array.isArray(a.required_tags) ||
        !a.required_tags.every(t => typeof t === 'string' && TAG.test(t) && !controls.test(t)))
      return failed('wrong-type-argument', 'Invalid journal update');
    const { id, date, body, expect_revision, required_tags } = a, token = readSecret(notes);
    if (!token) return failed('brain-unavailable', 'The Brain journal credential is not readable');
    const missing = () => failed('brain-journal-target', 'Brain did not return the held journal entry requested');
    const seen = new Set<string>();
    let after: string | undefined;
    // A generic open can edit a later visible entry for the same day. Find the
    // exact id instead of requiring it to be the first entry on the first page.
    for (;;) {
      const page = await this.ask('journal-list', notes, 'GET', 'v1/journal', { date, limit: '200', ...(after ? { after } : {}) }, undefined, undefined, token);
      if (page.error) return page;
      if (!isObj(page.value)) return missing();
      const { entries, next_cursor: next } = page.value;
      if (!Array.isArray(entries) || entries.length > 200 || !entries.every(n => isObj(n) && nodeId(n.id) && n.date === date) ||
          (next !== null && (typeof next !== 'string' || !next || next.length > 4096 || controls.test(next) || seen.has(next) || seen.size >= 4096))) return missing();
      if (entries.some(n => n.id === id)) break;
      if (next === null) return missing();
      seen.add(after = next);
    }
    const route = 'v1/nodes/' + id, read = () => this.ask('journal-node', notes, 'GET', route, {}, undefined, undefined, token);
    const target = await read();
    if (target.error) return target;
    const n = target.value;
    if (!journalRecord(n, id, date)) return missing();
    if (required_tags.length) {
      const who = await this.journalWhoami(token);
      if (who.error) return who;
      const hiding = isObj(who.value) && who.value.hiding;
      if (!isObj(hiding) || !required_tags.every(t => n.tags.includes(t) && Object.hasOwn(hiding, t)))
        return failed('brain-journal-open', 'This journal entry is open or its hiding tags have changed; no changes were sent');
    }
    const saved = await this.ask('journal-set', notes, 'PATCH', route, {}, { body, expect_revision }, undefined, token);
    if (saved.error?.condition === 'brain-note-conflict') {
      const current = (await read()).value;
      if (journalRecord(current, id, date)) saved.error.currentBody = current.body;
    }
    if (saved.error) return saved;
    return updateReceipt(saved.value, id, expect_revision) ? { value: { id, revision: saved.value.revision } }
      : failed('brain-unavailable', 'Brain did not confirm the requested journal update');
  }
  async journalAdd(a: unknown): Promise<CallResult> {
    const notes = this.notes;
    if (!notes) return failed('brain-unavailable', NO_NOTES);
    if (!journalFields(a, ['date', 'tz', 'body', 'hiding_tag']) || !journalDay(a.date) || !journalZone(a.tz)
      || typeof a.body !== 'string' || !a.body.trim() || a.body.includes('\0')
      || (a.hiding_tag !== false && (typeof a.hiding_tag !== 'string' || !TAG.test(a.hiding_tag) || controls.test(a.hiding_tag))))
      return failed('wrong-type-argument', 'brain-journal-add: a date, IANA time zone, nonblank Markdown body, and explicit hiding tag or false');
    const { date, tz, body, hiding_tag: tag } = a;
    // Both frames may have visited the day while it was empty. Serialize the
    // existence check and POST here, where all this daemon's writers meet.
    if (this.creatingJournalDays.has(date)) return failed('brain-refused', 'Another frame is saving this journal day');
    this.creatingJournalDays.add(date);
    try {
      const expectedToken = readSecret(notes);
      if (!expectedToken) return failed('brain-unavailable', 'The Brain journal credential is not readable');
      const page = await this.ask('journal-list', notes, 'GET', 'v1/journal', { date, limit: '1' }, undefined, undefined, expectedToken);
      if (page.error) return page;
      if (!isObj(page.value) || !Array.isArray(page.value.entries)) return failed('brain-unavailable', 'Brain returned an invalid journal page');
      if (page.value.entries.length || page.value.next_cursor !== null)
        return failed('brain-refused', 'A journal entry now exists for this day; reopen it and merge your draft');
      if (tag !== false) {
        const identity = await this.journalWhoami(expectedToken);
        if (identity.error) return identity;
        if (!isObj(identity.value) || !isObj(identity.value.hiding) || !Object.hasOwn(identity.value.hiding, tag))
          return failed('brain-journal-clearance', 'The journal writer is not cleared for the hiding tag. No entry was created.');
      }
      const tags = tag === false || tag === 'journal' ? ['journal'] : ['journal', tag];
      const r = await this.ask('journal-add', notes, 'POST', 'v1/journal', {}, { date, tz, body, tags }, undefined, expectedToken);
      if (r.error) return r.error.condition === 'brain-unavailable' ? unconfirmedCreate() : r;
      if (!isObj(r.value) || !nodeId(r.value.id) || !validRevision(r.value.revision)) return unconfirmedCreate();
      const { id, revision } = r.value;
      const n = (await this.ask('journal-node', notes, 'GET', 'v1/nodes/' + id, {}, undefined, undefined, expectedToken)).value;
      if (!journalRecord(n, id, date) || n.props.journal.tz !== tz || n.revision !== revision || n.body !== body ||
          !tags.every(t => n.tags.includes(t))) return unconfirmedCreate();
      if (tag !== false) {
        const who = (await this.journalWhoami(expectedToken)).value;
        if (!isObj(who) || !isObj(who.hiding) || !Object.hasOwn(who.hiding, tag)) return unconfirmedCreate();
      }
      return { value: { id, revision } };
    } finally { this.creatingJournalDays.delete(date); }
  }
  decks(): Promise<CallResult> {
    const reader = this.reviews ?? this.read;
    if (!reader) return Promise.resolve(failed('brain-unavailable', NO_READ));
    return this.ask('reviews-decks', reader, 'GET', 'v1/decks', {});
  }
  /* Every card, a page at a time until brain's next_cursor is null. A page that is not one, or a cursor brain
     gave before, ends the read with an error and no cards: a client must not take part of the cards for all. */
  async cards(): Promise<CallResult> {
    const reader = this.reviews ?? this.read;
    if (!reader) return failed('brain-unavailable', NO_READ);
    const cards: unknown[] = [], seen = new Set<string>();
    let after: string | null = null, bytes = 0;
    for (let page = 0; page < CARDS_PAGES; page++) {
      const r = await this.ask('reviews-cards', reader, 'GET', 'v1/cards', { limit: '200', ...(after !== null ? { after } : {}) });
      if (r.error) return r;
      const v = r.value;
      if (!isObj(v) || !Array.isArray(v.cards) || v.cards.length > 200 ||
          (v.next_cursor !== null && (typeof v.next_cursor !== 'string' || !v.next_cursor || v.next_cursor.length > 4096 || seen.has(v.next_cursor))))
        return failed('brain-unavailable', 'Brain returned an invalid page of cards');
      bytes += Buffer.byteLength(JSON.stringify(v.cards));
      if (bytes > CARDS_BYTES) break;
      cards.push(...v.cards);
      if (v.next_cursor === null) return { value: { cards, truncated: false } };
      seen.add(after = v.next_cursor);
    }
    this.log.warn('brain-read', { what: 'reviews-cards', truncated: cards.length });
    return { value: { cards, truncated: true } };
  }
  async reviewsList(a: unknown): Promise<CallResult> {
    const reader = this.reviews ?? this.read;
    if (!reader) return failed('brain-unavailable', NO_READ);
    const fields = a === undefined ? {} : a;
    const after = isObj(fields) ? fields.after ?? 0 : null, limit = isObj(fields) ? fields.limit ?? 100 : null;
    if (!journalFields(fields, ['after', 'limit'])
      || !(typeof after === 'string' && /^\d{1,20}$/.test(after) || Number.isSafeInteger(after) && (after as number) >= 0)
      || !Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 200)
      return failed('wrong-type-argument', 'brain-reviews: an optional cursor (after, from an earlier answer) and limit of 1–200');
    return this.ask('reviews-list', reader, 'GET', 'v1/reviews', { after: String(after), limit: String(limit) });
  }
  /* The reviews go to brain as given: brain checks each, and its refusal names the one it refused. */
  async reviewsAdd(a: unknown): Promise<CallResult> {
    if (!this.reviews) return failed('brain-unavailable', NO_REVIEWS);
    if (!journalFields(a, ['reviews']) || !Array.isArray(a.reviews) || !a.reviews.length || a.reviews.length > REVIEWS_AT_ONCE)
      return failed('wrong-type-argument', `brain-reviews-add: {reviews}, a list of 1 to ${REVIEWS_AT_ONCE} reviews`);
    return this.ask('reviews-add', this.reviews, 'POST', 'v1/reviews', {}, { reviews: a.reviews });
  }
  async follow(client: Client, on: unknown): Promise<CallResult> {
    if (on !== true) { if (this.feed) this.feed.leave(client); return { value: false }; }
    if (!this.feed) return failed('brain-unavailable', NO_READ);
    return { value: await this.feed.follow(client) };
  }
  stop() { for (const r of this.open) r.destroy(); this.open.clear(); if (this.feed) this.feed.stop(); }
}

let client: BrainClient | null = null;

// Fixed operations for the AI dispatcher. Configuration (including the credential) never becomes tool data.
export function planAiMemory(operation: BrainMemoryOperation, args: Readonly<Record<string, unknown>>): BrainMemoryPlan {
  const c = client, credential = operation === 'search' ? c?.read : c?.notes;
  if (!c || !credential) throw new Error('This Brain operation is not configured in edwind');
  const base = c.base.href;
  const route = operation === 'search' ? 'v1/titles' : 'v1/nodes';
  const url = new URL(route, c.base);
  const tags = operation === 'add' ? JSON.stringify(c.noteTags) : null;
  const check = () => {
    if (client !== c || c.base.href !== base || (operation === 'search' ? c.read : c.notes) !== credential
      || tags !== null && JSON.stringify(c.noteTags) !== tags)
      throw new Error('The approved Brain recipient changed');
  };
  let query: Record<string, string> = {}, body: Record<string, unknown> | undefined;
  if (operation === 'search') {
    query = { q: memoryQuery(args), limit: String(MEMORY_SEARCH_LIMIT) };
  } else {
    body = { kind: 'note', tags: [...c.noteTags], ...memoryNote(args) };
  }
  return {
    preview: `Separate Brain recipient: ${url.origin}${url.pathname}\n${operation === 'search' ? 'Search memory (up to five titles)' : 'Create a held memory note'}.\n${JSON.stringify(body ?? query, null, 2)}\n`,
    check,
    async run(signal) {
      check();
      const reply = await c.ask(`ai-memory-${operation}`, credential, operation === 'search' ? 'GET' : 'POST', route, query, body, signal);
      if (reply.error) throw new Error('Brain did not complete the approved operation');
      return operation === 'add' ? MEMORY_CREATED : memoryTitles(reply.value);
    },
  };
}
export async function install(server: Server): Promise<void> {
  const c = client = new BrainClient(server);
  const fields = (x: unknown) => (isObj(x) ? x : {});
  server.defineCommand('brain-titles', (_client, args) => c.titles(fields(args[0])));
  server.defineCommand('brain-node', (_client, args) => c.node(args[0]));
  server.defineCommand('brain-agenda', (_client, args) => c.agenda(fields(args[0])));
  server.defineCommand('brain-tasks', (_client, args) => c.tasks(fields(args[0])));
  server.defineCommand('brain-task-add', (_client, args) => c.taskAdd(args[0]));
  server.defineCommand('brain-task-set', (_client, args) => c.taskSet(args[0], args[1]));
  server.defineCommand('brain-note-add', (_client, args) => c.noteAdd(args[0]));
  server.defineCommand('brain-journal-copy', (_client, args) => c.journalCopy(args[0], args[1], args[2]));
  server.defineCommand('brain-note-set', (_client, args) => c.noteSet(args[0], args[1]));
  const arity = (name: string) => failed('wrong-number-of-arguments', `${name}: unexpected number of arguments`);
  server.defineCommand('brain-journal-list', (_client, args) => args.length === 1 ? c.journalList(args[0]) : arity('brain-journal-list'));
  server.defineCommand('brain-journal-node', (_client, args) => args.length === 1 ? c.journalNode(args[0]) : arity('brain-journal-node'));
  server.defineCommand('brain-journal-whoami', (_client, args) => args.length === 0 ? c.journalWhoami() : arity('brain-journal-whoami'));
  server.defineCommand('brain-journal-add', (_client, args) => args.length === 1 ? c.journalAdd(args[0]) : arity('brain-journal-add'));
  server.defineCommand('brain-journal-set', (_client, args) => args.length === 1 ? c.journalSet(args[0]) : arity('brain-journal-set'));
  server.defineCommand('brain-decks', (_client, args) => args.length === 0 ? c.decks() : arity('brain-decks'));
  server.defineCommand('brain-cards', (_client, args) => args.length === 0 ? c.cards() : arity('brain-cards'));
  server.defineCommand('brain-reviews', (_client, args) => args.length <= 1 ? c.reviewsList(args[0]) : arity('brain-reviews'));
  server.defineCommand('brain-reviews-add', (_client, args) => args.length === 1 ? c.reviewsAdd(args[0]) : arity('brain-reviews-add'));
  server.defineCommand('brain-tasks-follow', (cl, args) => c.follow(cl, args[0]));
  server.onDisconnect(cl => { if (c.feed) c.feed.leave(cl); });
}
export async function shutdown(): Promise<void> { if (client) client.stop(); client = null; }
export const name = 'brain';
