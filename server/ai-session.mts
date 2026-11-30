import { randomUUID } from 'node:crypto';
import type { SchemeValue, Server } from './main.mts';
import type { SchemeGen, Thread } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Define = (name: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue,
  gen?: (args: SchemeValue[]) => SchemeGen) => void;
type Message = { role: string; text: string; source: SchemeValue };
type Compaction = { cut: number; summary: string };
type Entry = Readonly<{
  id: string; parent: string | false; kind: string; data: SchemeValue;
  message?: Message; replyReason?: string; compaction?: Compaction;
}>;
type Session = {
  handle: SchemeValue; id: string; label: string; parent: string | false; persist: SchemeValue;
  log: Entry[]; index: Map<string, number>; compaction?: Compaction;
  jobs: Map<EdJob<SchemeValue>, Thread | undefined>;
  closed: boolean; writing: Thread | boolean; writeDone?: PromiseWithResolvers<void>;
};
const REPLY_REASONS = new Set(['done', 'length', 'tools', 'cancelled', 'error']);

export function installAiSessions(server: Server, D: Define) {
  const { L, Ed, threads } = server, { S } = L;
  const sessions = new WeakMap<object, Session>();
  const listeners = new Set<(session: SchemeValue) => void>();
  const error = (msg: string) => new S.SchemeError('user-error', msg, []);
  const intern = (name: string): SchemeValue => S.intern(name);
  const importedSource = intern('ai-imported-source');
  const historySource = intern('ai-history-source');
  const unavailableSource = intern('ai-unavailable-source');
  const replayedSource = intern('ai-replayed-source');
  const compactedSource = intern('ai-compacted-source');
  const alist = (rows: [string, SchemeValue][]): SchemeValue => S.listOf(rows.map(([key, val]) => S.cons(intern(key), val)));
  const blocking = (name: string, args: string, doc: string, gen: (args: SchemeValue[]) => SchemeGen) =>
    D(name, args, doc, () => { throw error(`${name}: cannot wait here`); }, gen);
  const control = (e: unknown) => e instanceof S.Unwind || e instanceof S.Interrupt || !!threads.current?.ts.unwinding;

  function* listItems(value: SchemeValue, who: string): Gen<void> {
    const seen = new Set<object>();
    while (value instanceof S.Pair) {
      if (seen.has(value)) throw error(`${who}: expected an acyclic list`);
      seen.add(value);
      yield value.car;
      value = value.cdr;
    }
    if (value !== S.NIL) throw error(`${who}: expected a proper list`);
  }
  function fields(value: SchemeValue, who: string) {
    const result = new Map<string, SchemeValue>();
    for (const pair of listItems(value, who)) {
      if (!(pair instanceof S.Pair) || !(pair.car instanceof S.Sym) || result.has(pair.car.name))
        throw error(`${who}: expected an alist with unique symbol keys`);
      result.set(pair.car.name, pair.cdr);
    }
    return result;
  }
  function key(value: SchemeValue, who: string): string {
    if (typeof value !== 'string' || !value) throw error(`${who}: expected a nonempty entry or session ID`);
    return value;
  }
  function symbol(value: SchemeValue, who: string): string {
    if (!(value instanceof S.Sym)) throw error(`${who}: expected a symbol`);
    return value.name;
  }
  function message(value: SchemeValue, who: string): Message {
    const f = fields(value, who), role = symbol(f.get('role'), who);
    if (role !== 'user' && role !== 'assistant' && role !== 'system') throw error(`${who}: invalid AI message role`);
    return { role, text: S.str(f.get('text'), who), source: f.get('source') ?? false };
  }
  function messageData(role: string, text: string, source: SchemeValue) {
    return alist([['role', intern(role)], ['text', text], ['source', source]]);
  }
  function getSession(handle: SchemeValue, who: string): Session {
    const session = sessions.get(handle);
    if (!session) throw error(`${who}: expected an AI session`);
    return session;
  }
  function open(s: Session, who: string) {
    if (s.closed) throw error(`${who}: AI session is closed`);
  }
  const isSession = (handle: SchemeValue): boolean => sessions.has(handle);
  const assertOpen = (handle: SchemeValue): void => open(getSession(handle, 'ai-session'), 'ai-session');
  const label = (handle: SchemeValue): string => getSession(handle, 'ai-session-label').label;

  // Copy only readable Scheme data. Live handles and procedures can't appear in public snapshots.
  // Use an explicit stack so a long list doesn't consume the host call stack.
  function copyDatum(value: SchemeValue, who: string): SchemeValue {
    const atom = (v: SchemeValue) => v === S.NIL || v instanceof S.Sym || v instanceof S.Char
      || typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'bigint';
    if (atom(value)) return value;
    type Frame = { original: SchemeValue; copy: SchemeValue; vector: boolean; index: number; active: boolean };
    const seen = new WeakMap<object, Frame>(), stack: Frame[] = [];
    function descend(v: SchemeValue): SchemeValue {
      if (atom(v)) return v;
      const vector = Array.isArray(v);
      if (!vector && !(v instanceof S.Pair)) throw error(`${who}: entry data must be readable Scheme data`);
      const found = seen.get(v);
      if (found) {
        if (found.active) throw error(`${who}: entry data must be acyclic`);
        return found.copy;
      }
      const frame = { original: v, copy: vector ? new Array(v.length) : S.cons(false, false), vector, index: 0, active: true };
      seen.set(v, frame);
      stack.push(frame);
      return frame.copy;
    }
    const result = descend(value);
    while (stack.length) {
      const frame = stack[stack.length - 1], i = frame.index++;
      if (frame.vector ? i === frame.original.length : i === 2) {
        frame.active = false;
        stack.pop();
      } else if (frame.vector) frame.copy[i] = descend(frame.original[i]);
      else if (i === 0) frame.copy.car = descend(frame.original.car);
      else frame.copy.cdr = descend(frame.original.cdr);
    }
    return result;
  }
  function entryValue(s: Session, entry: Entry): SchemeValue {
    return alist([['id', entry.id], ['session-id', s.id], ['parent', entry.parent], ['kind', intern(entry.kind)],
      ['data', copyDatum(entry.data, 'ai-session-entry')]]);
  }
  function entries(handle: SchemeValue): SchemeValue {
    const s = getSession(handle, 'ai-session-entries');
    return S.listOf(s.log.map(entry => entryValue(s, entry)));
  }
  function history(handle: SchemeValue): SchemeValue {
    const s = getSession(handle, 'ai-history'), out: SchemeValue[] = [];
    if (s.compaction) out.push(messageData('system', s.compaction.summary, compactedSource));
    for (let i = (s.compaction?.cut ?? -1) + 1; i < s.log.length; i++) {
      const m = s.log[i].message;
      if (m) out.push(messageData(m.role, m.text, m.role === 'user' && m.source === false ? historySource : m.source));
    }
    // Tool calls/results are intentionally not projected before the dispatcher owns pairing.
    return S.listOf(out);
  }

  function warnHook(name: string, client = threads.current?.client) {
    server.log.warn('ai', { event: 'session observer failed', hook: name });
    client?.send({ t: 'msg', level: 'warn', text: `${name} observer failed` });
  }
  function* notify(name: string, args: SchemeValue[], client = threads.current?.client): Gen<void> {
    let hooks: SchemeValue[];
    try { hooks = L.hookFns(name); }
    catch (e) { if (control(e)) throw e; warnHook(name, client); return; }
    for (const hook of hooks) {
      try { yield* S.applyG(L.toFn(hook), args); }
      catch (e) { if (control(e)) throw e; warnHook(name, client); }
    }
  }
  function changed(s: Session) {
    for (const listener of listeners) {
      try { listener(s.handle); }
      catch { server.log.warn('ai', { event: 'session view update failed' }); }
    }
  }
  function newSession(label: string, parent: string | false, persist: SchemeValue, id: string = randomUUID()): Session {
    const handle = Object.freeze({ __print: () => `#<ai-session ${JSON.stringify(label)}>` });
    return { handle, id, label, parent, persist, log: [], index: new Map(), jobs: new Map(), closed: false, writing: false };
  }
  function* publishSession(s: Session): Gen<SchemeValue> {
    sessions.set(s.handle, s);
    yield* notify('ai-session-start-hook', [s.handle]);
    return s.handle;
  }
  function* create(label: string, parentEntry: SchemeValue, persist: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-session';
    const parent = parentEntry === false ? false : key(fields(parentEntry, who).get('id'), who);
    return yield* publishSession(newSession(label, parent, persist === false ? false : S.proc(persist, who)));
  }

  function normalize(kind: string, value: SchemeValue, who: string, replay = false): Pick<Entry, 'data' | 'message' | 'replyReason'> {
    if (kind === 'message') {
      const m = message(value, who), { role, text, source } = m;
      // The live provenance handle is opaque and never crosses the persistence boundary.
      // Replayed user text does not acquire the trust granted to a newly typed prompt.
      const stored = source === false || source === importedSource || source === replayedSource || source === compactedSource
        || source === historySource ? source : unavailableSource;
      if (replay) m.source = source === false && role === 'user' ? replayedSource : stored;
      return { data: messageData(role, text, stored), message: m };
    }
    if (kind === 'reply') {
      const f = fields(value, who), reason = symbol(f.get('reason'), who);
      if (!REPLY_REASONS.has(reason)) throw error(`${who}: invalid reply stop reason`);
      const text: string = S.str(f.get('text'), who);
      // A condition can contain live continuations, transport details, or credentials.
      if (f.has('condition')) f.set('condition', f.get('condition') !== false);
      return { data: copyDatum(alist([...f]), who), replyReason: reason,
        message: reason === 'done' && text ? { role: 'assistant', text, source: false } : undefined };
    }
    return { data: copyDatum(value, who) };
  }
  function record(s: Session, entry: Entry) {
    s.index.set(entry.id, s.log.length);
    s.log.push(entry);
    if (entry.compaction) s.compaction = entry.compaction;
  }
  function* write<T>(s: Session, who: string, body: () => Gen<T>): Gen<T> {
    open(s, who);
    if (s.writing) throw error(`${who}: another append is in progress for this session`);
    s.writing = threads.current ?? true;
    try { return yield* body(); }
    finally { s.writing = false; s.writeDone?.resolve(); s.writeDone = undefined; }
  }
  function* save(s: Session, kind: string, payload: Omit<Entry, 'id' | 'parent' | 'kind'>, who: string): Gen<SchemeValue> {
    open(s, who);
    const entry: Entry = { id: randomUUID(), parent: s.log.at(-1)?.id ?? s.parent, kind, ...payload };
    if (s.persist !== false) {
      let ok: SchemeValue;
      try { ok = yield* S.applyG(s.persist, [entryValue(s, entry)]); }
      catch (e) {
        if (control(e)) throw e;
        throw error(`${who}: persistence failed; entry was not committed`);
      }
      if (ok === false) throw error(`${who}: persistence failed; entry was not committed`);
    }
    record(s, entry);
    changed(s);
    return entryValue(s, entry);
  }
  function* append(handle: SchemeValue, kind: string, data: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-append!', s = getSession(handle, who);
    if (kind === 'compact') throw error(`${who}: append compactions with ai-compact!`);
    return yield* write(s, who, function* () { return yield* save(s, kind, normalize(kind, data, who), who); });
  }
  function cutIndex(s: Session, id: string, who: string) {
    const cut = s.index.get(id);
    if (cut === undefined || cut < (s.compaction?.cut ?? -1)) throw error(`${who}: cut is not in this session's retained range`);
    // Treat a tools reply and its adjacent results as one group, even though Step 3 does not project them.
    if (s.log[cut + 1]?.kind === 'result') {
      let at = cut;
      while (at >= 0 && s.log[at].kind === 'result') at--;
      if (s.log[at]?.replyReason === 'tools') throw error(`${who}: cannot cut inside a tool call/result group`);
    }
    return cut;
  }
  function compactionData(id: string, summary: string) {
    return alist([['cut', id], ['summary', summary]]);
  }
  function* compact(handle: SchemeValue, cutValue: SchemeValue, input: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-compact!', s = getSession(handle, who);
    return yield* write(s, who, function* () {
      const id = key(typeof cutValue === 'string' ? cutValue : fields(cutValue, who).get('id'), who);
      const cut = cutIndex(s, id, who);
      let summary = S.str(input, who);
      for (const hook of L.hookFns('ai-compact-hook')) {
        const next = yield* S.applyG(L.toFn(hook), [handle, entryValue(s, s.log[cut]), summary]);
        if (next === false) continue;
        if (next instanceof S.Pair && next.car === intern('deny')) throw error(`${who}: compaction denied by ai-compact-hook`);
        summary = S.str(next, who);
      }
      return yield* save(s, 'compact', { data: compactionData(id, summary), compaction: { cut, summary } }, who);
    });
  }
  function* replay(label: string, publicEntries: SchemeValue, persist: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-session-replay', fn = persist === false ? false : S.proc(persist, who);
    let s: Session | undefined;
    for (const value of listItems(publicEntries, who)) {
      const f = fields(value, who), id = key(f.get('id'), who), sessionId = key(f.get('session-id'), who);
      const parent = f.get('parent') === false ? false : key(f.get('parent'), who), kind = symbol(f.get('kind'), who);
      s ??= newSession(label, parent, fn, sessionId);
      if (s.id !== sessionId || id === s.parent || parent !== (s.log.at(-1)?.id ?? s.parent) || s.index.has(id))
        throw error(`${who}: entries must form one session's parent chain with unique IDs`);
      const data = f.get('data');
      if (kind === 'compact') {
        const detail = fields(data, who), cutId = key(detail.get('cut'), who), cut = cutIndex(s, cutId, who);
        const summary = S.str(detail.get('summary'), who);
        record(s, { id, parent, kind, data: compactionData(cutId, summary), compaction: { cut, summary } });
      } else record(s, { id, parent, kind, ...normalize(kind, data, who, true) });
    }
    return yield* publishSession(s ?? newSession(label, false, fn));
  }
  function bindJob(handle: SchemeValue, job: EdJob<SchemeValue>): void {
    const s = getSession(handle, 'ai-start');
    if (s.closed) { job.cancel(); return; }
    s.jobs.set(job, undefined);
    const release = () => { if (!s.jobs.get(job)) s.jobs.delete(job); };
    void job.promise.then(release, release);
  }
  function bindRunningJob(handle: SchemeValue, job: EdJob<SchemeValue>): void {
    const s = getSession(handle, 'ai-start'), thread = threads.current;
    if (!thread || !s.jobs.has(job)) throw error('ai-start: missing session job binding');
    s.jobs.set(job, thread);
    const release = () => { s.jobs.delete(job); };
    void thread.done.then(release, release);
  }
  function* close(handle: SchemeValue, reason: SchemeValue): Gen<SchemeValue> {
    const s = getSession(handle, 'ai-session-close!');
    if (s.closed) return false;
    s.closed = true;
    const caller = threads.current;
    let self = !!caller && s.writing === caller;
    const pending: Promise<SchemeValue>[] = [];
    if (s.writing) pending.push((s.writeDone ??= Promise.withResolvers<void>()).promise);
    for (const [job, thread] of s.jobs) {
      if (thread && thread === caller) self = true;
      pending.push(thread?.done ?? job.promise);
      job.cancel();
    }
    changed(s);
    if (!pending.length) {
      yield* notify('ai-session-end-hook', [handle, reason]);
      return true;
    }
    const settled = Promise.allSettled(pending);
    // Keep the close notification independent of the initiating thread: a session job may
    // close its own session, and cancellation unwinds that job before end hooks run.
    const notification = threads.spawn(function* () {
      yield new S.Block(settled, 'AI session cancellation');
      yield* notify('ai-session-end-hook', [handle, reason], caller?.client);
    }, { name: 'AI session close', buffer: Ed.E.current, debugOnError: false });
    if (self) return false;
    yield new S.Block(notification.done, 'AI session close');
    return true;
  }
  function* turnNext(handle: SchemeValue, reply: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-turn-next', s = getSession(handle, who);
    open(s, who);
    if (fields(reply, who).get('reason') !== intern('done')) throw error(`${who}: expected a successful reply`);
    for (const hook of L.hookFns('ai-turn-end-hook')) {
      const value = yield* S.applyG(L.toFn(hook), [handle, reply]);
      open(s, who);
      if (value === false) continue;
      const m = message(value, who);
      if (m.role !== 'user') throw error(`${who}: continuation must be a user message`);
      return messageData(m.role, m.text, m.source);
    }
    return false;
  }

  L.defvar('ai-session-start-hook', S.NIL, 'Observe (session) after an AI session is created or replayed.');
  L.defvar('ai-session-end-hook', S.NIL, 'Observe (session reason) after an AI session closes and its work unwinds.');
  L.defvar('ai-compact-hook', S.NIL, 'Guard (session cut-entry summary). Return a replacement string, #f to keep it, or (deny reason).');
  L.defvar('ai-turn-end-hook', S.NIL, 'Guard (session reply). Return a user message asking the driver to continue or #f to pass.');
  blocking('ai-session', 'label parent-entry persist', 'Create an empty session. PARENT-ENTRY is #f or a public entry to branch from; PERSIST is #f or a procedure receiving a detached entry alist. A #f result or an error fails the save.',
    function* ([label, parentEntry, persist]) { return yield* create(S.str(label, 'ai-session'), parentEntry, persist); });
  blocking('ai-session-replay', 'label entries [persist]', 'Reconstruct one session from persisted public entries in log order, without saving them again or trusting replayed text as freshly typed.',
    function* ([label, input, persist = false]) { return yield* replay(S.str(label, 'ai-session-replay'), input, persist); });
  blocking('ai-append!', 'session kind data', 'Append an entry after persistence succeeds. Concurrent or reentrant appends to the same session are rejected.',
    function* ([handle, kind, data]) { return yield* append(handle, symbol(kind, 'ai-append!'), data); });
  D('ai-session-label', 'session', 'Return the label of SESSION.', ([handle]) => label(handle));
  D('ai-history', 'session', 'Project a fresh list of messages from the log, skipping failed replies and unpaired tool traffic.', ([handle]) => history(handle));
  D('ai-session-entries', 'session', 'Return detached copies of all entries, including compacted history, in log order.', ([handle]) => entries(handle));
  blocking('ai-session-close!', 'session [reason]', 'Close and cancel SESSION without deleting its log. Returns #t after closing or #f if already closed or called by its own job or writer. A job closing itself requests cancellation but does not wait for itself. An in-flight save outside a cancelled job may finish before the end hooks run.',
    function* ([handle, reason = intern('closed')]) { return yield* close(handle, reason); });
  blocking('ai-compact!', 'session cut summary', 'Append a summary of history through CUT (an entry or its ID), retaining the log and projecting the suffix.',
    function* ([handle, cut, summary]) { return yield* compact(handle, cut, summary); });
  blocking('ai-turn-next', 'session reply', 'Run the continuation guards for a successful reply. Never append or start another round.',
    function* ([handle, reply]) { return yield* turnNext(handle, reply); });

  return { isSession, assertOpen, label, append, create, history, entries, bindJob, bindRunningJob,
    onChange(listener: (session: SchemeValue) => void): void { listeners.add(listener); } };
}
