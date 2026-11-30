// Provider request lifecycle and the usage.jsonl format shared by both editor owners.
import { parseJSON, REQUEST_DEADLINE_MS, ROUND_RECEIVE } from './ai-models.mts';
import type { Backend, Gate, ModelSignal, RoundResult, RoundStream, Usage } from './ai-models.mts';
import { Aborted, jsonToScheme } from './scheme-values.mts';
import type { Lisp, Log, SchemeValue } from './main.mts';

export const USAGE_DAYS = 30; // R12.14

type Scheme = Lisp['S'];
type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Request = { model: string | null; tier: string | null; caller: string };
type RequestRecord = Request & { backend: string; startedAt: number };
type UsageLine = Omit<RequestRecord, 'startedAt'> & {
  at: string; inputTokens: number; outputTokens: number; latencyMs: number; error?: string;
};
type UsageRow = { requests: number; inputTokens: number; outputTokens: number };
export interface UsageSummary extends UsageRow {
  days: number; since: string; errors: number; latencyMs: number;
  byModel: Record<string, UsageRow>; byCaller: Record<string, UsageRow>; byBackend: Record<string, UsageRow>;
}
export interface UsageStorage {
  read(): string | null;
  append(line: string): void;
}

export function validModelCaller(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value);
}

export function legacyModelCaller(S: Scheme, value: SchemeValue, who: string): string {
  const caller = (value instanceof S.Sym ? value.name : typeof value === 'string' ? value : null) || 'gptel';
  if (!validModelCaller(caller)) throw new S.SchemeError('user-error', `${who}: invalid usage caller`, []);
  return caller;
}

/* A condition's code, never the condition's text or irritants. */
export function modelErrorCode(S: Scheme, error: unknown): string {
  if (error instanceof Aborted || error instanceof S.Unwind || error instanceof S.Interrupt) return 'cancelled';
  if (error instanceof S.SchemeError && error && typeof error === 'object' && 'kind' in error) {
    switch (error.kind) {
      case 'cancelled': case 'quit': return 'cancelled';
      case 'timeout': return 'timeout';
      case 'user-error': return 'sampling_disabled';
      case 'credential-origin': return 'credential_origin';
      case 'http-error': return 'upstream_error';
    }
  }
  return 'error';
}

function aggregate(text: string | null, days: number): UsageSummary {
  const since = Date.now() - days * 86_400_000;
  const out: UsageSummary = { days, since: new Date(since).toISOString(), requests: 0, errors: 0, inputTokens: 0,
    outputTokens: 0, latencyMs: 0, byModel: Object.create(null), byCaller: Object.create(null), byBackend: Object.create(null) };
  const add = (group: Record<string, UsageRow>, name: unknown, input: number, output: number) => {
    const key = typeof name === 'string' && name ? name : '?';
    const row = group[key] ??= { requests: 0, inputTokens: 0, outputTokens: 0 };
    row.requests++; row.inputTokens += input; row.outputTokens += output;
  };
  if (!text) return out;
  for (let first = 0; first < text.length;) {
    const end = text.indexOf('\n', first);
    const j = parseJSON<Record<string, unknown>>(text.slice(first, end === -1 ? text.length : end));
    first = end === -1 ? text.length : end + 1;
    if (!j || typeof j.at !== 'string' || !(Date.parse(j.at) >= since)) continue;
    const input = typeof j.inputTokens === 'number' && Number.isFinite(j.inputTokens) ? j.inputTokens : 0;
    const output = typeof j.outputTokens === 'number' && Number.isFinite(j.outputTokens) ? j.outputTokens : 0;
    out.requests++; if (j.error) out.errors++;
    out.inputTokens += input; out.outputTokens += output;
    if (typeof j.latencyMs === 'number' && Number.isFinite(j.latencyMs)) out.latencyMs += j.latencyMs;
    add(out.byModel, j.model, input, output);
    add(out.byCaller, j.caller, input, output);
    add(out.byBackend, j.backend, input, output);
  }
  return out;
}

export class ModelAccounting {
  private readonly active = new Set<RequestRecord>();
  private readonly S: Scheme;
  private readonly storage: UsageStorage;
  private readonly log: Pick<Log, 'info' | 'warn'>;
  constructor(S: Scheme, storage: UsageStorage, log: Pick<Log, 'info' | 'warn'>) {
    this.S = S; this.storage = storage; this.log = log;
  }
  get running() { return this.active.size; }
  summary(days = USAGE_DAYS): UsageSummary { return aggregate(this.storage.read(), days); }
  runningAlists(): SchemeValue {
    const now = Date.now();
    return this.S.listOf(Array.from(this.active, r => jsonToScheme(this.S, { ...r, runningMs: now - r.startedAt })));
  }
  /* Start only once a slot is held; startedAt can include the time spent waiting for the slot. */
  start(b: Backend, req: Request, startedAt: number): (usage: Usage, error?: unknown) => void {
    const rec = { backend: b.name, model: req.model, tier: req.tier || null, caller: req.caller, startedAt };
    this.active.add(rec);
    return (usage, error) => {
      if (!this.active.delete(rec)) return;
      const now = Date.now();
      const line: UsageLine = { at: new Date(now).toISOString(), backend: rec.backend, model: rec.model, tier: rec.tier,
        inputTokens: usage.input, outputTokens: usage.output, latencyMs: now - startedAt, caller: rec.caller };
      if (error !== undefined) line.error = modelErrorCode(this.S, error);
      this.log.info('model', line);
      try { this.storage.append(JSON.stringify(line) + '\n'); }
      catch { this.log.warn('models', { usage: 'append failed' }); }
    };
  }
  *trackG<T>(gate: Gate, b: Backend, req: Request, abort: (reason: unknown) => void,
    run: (deadline: number, usage: Usage) => Gen<T>, pull = false, deadlineMs = REQUEST_DEADLINE_MS): Gen<T> {
    const startedAt = Date.now(), ticket = gate.acquire(), S = this.S;
    let acquired = false;
    try { yield new S.Block(ticket.promise, 'a model slot'); acquired = true; }
    finally { if (!acquired) ticket.cancel(); }
    const end = this.start(b, req, startedAt), usage = { input: 0, output: 0 }, deadline = startedAt + deadlineMs;
    const timeout = () => new S.SchemeError('timeout', 'AI request passed its deadline', []);
    let finished = false, completed = false;
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      try { abort(error); }
      finally { ticket.cancel(); end(usage, error); }
    };
    // A pull consumer can park between ai-next calls; expire and return the slot while parked.
    const timer = pull ? setTimeout(() => finish(timeout()), Math.max(0, deadline - Date.now())) : undefined;
    timer?.unref?.(); // node's handle; native timers are numeric
    try {
      if (Date.now() >= deadline) throw timeout();
      const result = yield* run(deadline, usage);
      completed = true;
      return result;
    } catch (error) { finish(error); throw error; }
    finally {
      clearTimeout(timer);
      if (!finished) finish(completed ? undefined : new Aborted());
    }
  }
}

export function* driveModelRoundG(S: Scheme, round: RoundStream, signal: ModelSignal, beginReceive: () => Gen<void>): Gen<RoundResult> {
  try {
    for (;;) {
      signal.throwIfAborted();
      const event: Awaited<ReturnType<RoundStream['next']>> = yield new S.Block(round.next(), 'an AI provider response');
      signal.throwIfAborted();
      if (event.done) return event.value;
      if (event.value === ROUND_RECEIVE) yield* beginReceive();
      else yield event.value;
    }
  } finally { void round.return(undefined!).catch(() => {}); }
}

export function defineModelAccounting(S: Scheme, accounting: ModelAccounting,
  D: (name: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue) => unknown) {
  const tokens = (row: UsageRow) => ({ 'input-tokens': row.inputTokens, 'output-tokens': row.outputTokens });
  const rows = (group: Record<string, UsageRow>) => Object.fromEntries(Object.entries(group).map(([name, row]) =>
    [name, { requests: row.requests, ...tokens(row) }]));
  D('%model-usage', '[days]', 'The usage of the last DAYS days (default 30) as an alist (R12.14): days since requests errors input-tokens output-tokens latency-ms by-model by-caller by-backend.', ([d]) => {
    const u = accounting.summary(d === undefined || d === false ? USAGE_DAYS : S.num(d, 'model-usage'));
    return jsonToScheme(S, { days: u.days, since: u.since, requests: u.requests, errors: u.errors, ...tokens(u),
      'latency-ms': u.latencyMs, 'by-model': rows(u.byModel), 'by-caller': rows(u.byCaller), 'by-backend': rows(u.byBackend) });
  });
  D('%model-requests', '', 'The model requests running now, as alists.', () => accounting.runningAlists());
}
