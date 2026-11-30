import { byteLength } from './ai-owner.mts';
import type { AiOwner, AiThread } from './ai-owner.mts';
import { toolJsonScheme, toolSchemeJson } from './ai-tool-schema.mts';
import type { Json, JsonObject } from './ai-tool-schema.mts';
import type { SchemeValue } from './main.mts';
import { MAX_PROMPT_BYTES, MAX_ROUND_CALLS, MAX_TOOL_VALUE_BYTES, validToolIdentifier } from './ai-models.mts';
import type { ToolHistory, ToolHistoryBlock } from './models.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Define = (name: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue,
  gen?: (args: SchemeValue[]) => SchemeGen) => void;
type Message = { role: string; text: string; source: SchemeValue };
type Compaction = { cut: number; summary: string };
type ToolReply = Pick<ToolHistory, 'blocks' | 'bytes' | 'text'>;
type ToolResult = ToolHistory['results'][number] & { bytes: number };
type Entry = Readonly<{
  id: string; parent: string | false; kind: string; data: SchemeValue;
  typed?: true;
  message?: Message; toolReply?: ToolReply; toolResult?: ToolResult; compaction?: Compaction;
}>;
type Session = {
  handle: SchemeValue; id: string; label: string; parent: string | false; persist: SchemeValue;
  log: Entry[]; index: Map<string, number>; compaction?: Compaction;
  jobs: Map<EdJob<SchemeValue>, AiThread | undefined>;
  closed: boolean; writing: AiThread | boolean; writeDone?: PromiseWithResolvers<void>;
};
const REPLY_REASONS = new Set(['done', 'length', 'tools', 'cancelled', 'error']);
const TOOL_OUTCOMES = new Set(['ok', 'denied', 'error']);
const TOOL_APPROVAL = 'tool-approval';
const OWNER_ENTRIES = new Set([TOOL_APPROVAL, 'procedure-proposal', 'procedure-approval', 'procedure-activation', 'procedure-revocation',
  'external-permission', 'external-disclosure']);
const toolHistorySources = new WeakMap<object, ToolHistory>();
export const toolHistoryOf = (source: unknown): ToolHistory | undefined =>
  source !== null && typeof source === 'object' ? toolHistorySources.get(source) : undefined;

export function installAiSessions(server: AiOwner, D: Define) {
  const { Ed, L, threads, randomUUID } = server, { S } = L;
  const sessions = new WeakMap<object, Session>();
  const listeners = new Set<(session: SchemeValue) => void>();
  const projectedTools = new WeakMap<Entry, SchemeValue>();
  const providerReplies = new WeakMap<object, ToolHistoryBlock[]>();
  const typedPrompts = new WeakMap<object, string>();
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
  function fields(value: SchemeValue, who: string, limit = Infinity) {
    const result = new Map<string, SchemeValue>();
    for (const pair of listItems(value, who)) {
      if (result.size >= limit || !(pair instanceof S.Pair) || !(pair.car instanceof S.Sym) || result.has(pair.car.name))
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
  function history(handle: SchemeValue, includeTools = true, from = 0): SchemeValue {
    const s = getSession(handle, 'ai-history'), out: SchemeValue[] = [];
    if (s.compaction && from === 0) out.push(messageData('system', s.compaction.summary, compactedSource));
    for (let i = Math.max(from, (s.compaction?.cut ?? -1) + 1); i < s.log.length; i++) {
      const entry = s.log[i], m = entry.message;
      if (m) out.push(messageData(m.role, m.text, m.role === 'user' && m.source === false ? historySource : m.source));
      if (!includeTools || !entry.toolReply) continue;
      const end = toolGroupEnd(s.log, i);
      if (end === undefined) continue;
      out.push(messageData('assistant', entry.toolReply.text, toolGroupSource(s.log, i, end, entry.toolReply)));
      i = end;
    }
    return S.listOf(out);
  }

  function typedExport(handle: SchemeValue) {
    const s = getSession(handle, 'AI history export');
    open(s, 'AI history export');
    const parts: string[] = [], ids: string[] = [];
    const heading = '# Earlier messages typed by the user (explicit export)\n\n';
    let bytes = byteLength(heading);
    for (const entry of s.log) {
      const m = entry.message;
      if (!entry.typed || entry.kind !== 'message' || m?.role !== 'user' || m.source !== false) continue;
      let fenceLength = 3;
      for (const run of m.text.matchAll(/^ {0,3}(~{3,})/gm)) fenceLength = Math.max(fenceLength, run[1].length + 1);
      const fence = '~'.repeat(fenceLength);
      const part = `## Message ${ids.length + 1}\n\n${fence}text\n${m.text}${m.text.endsWith('\n') ? '' : '\n'}${fence}`;
      bytes += byteLength(part) + (parts.length ? 2 : 0);
      if (bytes > 8 * 1024) throw error('Typed history exceeds the export limit; type a shorter summary instead');
      parts.push(part); ids.push(entry.id);
    }
    if (!ids.length) throw error('There are no original typed messages to export');
    return { text: heading + parts.join('\n\n'), ids };
  }

  // The group includes any interleaved owner approval audit entries. A missing,
  // extra, substituted, or reordered result invalidates the entire group.
  function toolGroupEnd(log: Entry[], start: number): number | undefined {
    const reply = log[start]?.toolReply;
    if (!reply) return undefined;
    let at = start;
    const advance = () => {
      do { at++; } while (log[at]?.kind === TOOL_APPROVAL);
      return log[at];
    };
    for (const block of reply.blocks) {
      if (block.type !== 'toolCall') continue;
      const answer = advance()?.toolResult;
      if (!answer || answer.id !== block.id || answer.name !== block.name) return undefined;
    }
    const end = at;
    return advance()?.kind === 'result' ? undefined : end;
  }

  function toolGroupSource(log: Entry[], start: number, end: number, reply: ToolReply): SchemeValue {
    const entry = log[start], existing = projectedTools.get(entry);
    if (existing) return existing;
    const results: ToolResult[] = [];
    let bytes = reply.bytes;
    for (let i = start + 1; i <= end; i++) {
      const result = log[i].toolResult;
      if (!result) continue; // Owner-only approval audit entry.
      results.push(result);
      bytes += result.bytes;
    }
    const source = Object.freeze({ __print: () => '#<ai-tool-history>' });
    toolHistorySources.set(source, { text: reply.text, blocks: reply.blocks, results, bytes });
    projectedTools.set(entry, source);
    return source;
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

  const head = (s: Session) => s.log.at(-1)?.id ?? s.parent;
  function* fork(handle: SchemeValue, label: string): Gen<SchemeValue> {
    const who = 'ai-fork!', parent = getSession(handle, who);
    open(parent, who);
    for (const hook of L.hookFns('ai-sub-agent-spawn-hook')) {
      const decision = yield* S.applyG(L.toFn(hook), [handle, label]);
      open(parent, who);
      if (decision === false) continue;
      if (decision instanceof S.Pair && decision.car === intern('deny'))
        throw error(`${who}: child session denied by ai-sub-agent-spawn-hook`);
      throw error(`${who}: invalid ai-sub-agent-spawn-hook decision`);
    }
    return yield* publishSession(newSession(label, head(parent), false));
  }

  function annotateToolReply(value: SchemeValue, blocks?: ToolHistoryBlock[]): SchemeValue {
    if (blocks) providerReplies.set(value, blocks);
    return value;
  }

  function normalizeToolReply(f: Map<string, SchemeValue>, text: string, provided: ToolHistoryBlock[] | undefined,
      persisted: SchemeValue, who: string): ToolReply | undefined {
    const calls: Extract<ToolHistoryBlock, { type: 'toolCall' }>[] = [];
    const ids = new Set<string>();
    let bytes = 0;
    for (const value of listItems(f.get('calls') ?? S.NIL, who)) {
      if (calls.length >= MAX_ROUND_CALLS) throw error(`${who}: exceeded tool call budget`);
      const call = fields(value, who, 16), id = call.get('id'), name = call.get('name');
      if (!validToolIdentifier(id) || !validToolIdentifier(name) || ids.has(id)) throw error(`${who}: invalid tool call ID or name`);
      let args: JsonObject;
      try { args = toolSchemeJson(S, call.get('arguments'), 'arguments') as JsonObject; }
      catch { throw error(`${who}: invalid tool call arguments`); }
      bytes += byteLength(JSON.stringify(args)) + id.length + name.length + 64;
      if (bytes > MAX_PROMPT_BYTES) throw error(`${who}: exceeded tool block byte budget`);
      calls.push({ type: 'toolCall', id, name, arguments: args });
      ids.add(id);
    }
    if (!calls.length && !provided && persisted === undefined) return undefined;
    if (!calls.length) throw error(`${who}: tool layout needs a call`);
    let layout: Iterable<SchemeValue>;
    if (provided) {
      let i = 0;
      layout = provided.map(block => {
        if (block.type === 'text') return block.text;
        const call = calls[i++];
        if (!call || call.id !== block.id || call.name !== block.name
            || JSON.stringify(call.arguments) !== JSON.stringify(block.arguments))
          throw error(`${who}: tool blocks do not match reply calls`);
        return false;
      });
    } else if (persisted !== undefined) layout = listItems(persisted, who);
    else layout = [...(text ? [text] : []), ...calls.map(() => false)];

    // Only the text/call interleave needs separate persistence. The validated
    // event arguments themselves have a lossless readable Scheme encoding.
    const blocks: ToolHistoryBlock[] = [], saved: SchemeValue[] = [];
    let offset = 0, i = 0;
    for (const piece of layout) {
      if (blocks.length >= 1024) throw error(`${who}: exceeded tool block count`);
      if (piece === false && i < calls.length) blocks.push(calls[i++]);
      else if (typeof piece === 'string' && text.startsWith(piece, offset)) {
        offset += piece.length;
        if (piece.length > MAX_PROMPT_BYTES) throw error(`${who}: exceeded tool block byte budget`);
        bytes += byteLength(JSON.stringify(piece)) + 32;
        if (bytes > MAX_PROMPT_BYTES) throw error(`${who}: exceeded tool block byte budget`);
        blocks.push({ type: 'text', text: piece });
      } else throw error(`${who}: tool layout does not match reply text or calls`);
      saved.push(piece);
    }
    if (i !== calls.length || offset !== text.length) throw error(`${who}: tool layout does not match reply text or calls`);
    f.set('tool-layout', S.listOf(saved));
    return { blocks, bytes, text };
  }

  function normalizeToolResult(value: SchemeValue, who: string): Pick<Entry, 'data' | 'toolResult'> {
    const f = fields(value, who, 16), id = f.get('id'), name = f.get('name'), outcome = symbol(f.get('outcome'), who);
    if (!validToolIdentifier(id) || !validToolIdentifier(name) || !TOOL_OUTCOMES.has(outcome))
      throw error(`${who}: invalid tool result ID, name or outcome`);
    const result = f.get('value') ?? false, reason = f.get('reason') ?? false, sources = f.get('sources') ?? false;
    if (reason !== false && typeof reason !== 'string' && !(reason instanceof S.Sym))
      throw error(`${who}: invalid tool result reason`);
    let encoded: Json;
    try { encoded = toolSchemeJson(S, result); }
    catch { throw error(`${who}: invalid tool result value`); }
    const explanation = reason instanceof S.Sym ? reason.name : reason;
    if (typeof explanation === 'string' && (explanation.length > MAX_TOOL_VALUE_BYTES || byteLength(explanation) > MAX_TOOL_VALUE_BYTES))
      throw error(`${who}: exceeded tool result byte budget`);
    const isError = outcome !== 'ok';
    const unavailable = sources === unavailableSource;
    const text = unavailable ? 'Source provenance is unavailable after replay.' :
      isError ? `${outcome}${explanation ? `: ${explanation}` : ''}` : typeof result === 'string' ? result : JSON.stringify(encoded);
    const bytes = byteLength(JSON.stringify(text)) + id.length + name.length;
    return {
      data: alist([['id', id], ['name', name], ['outcome', intern(outcome)], ['value', toolJsonScheme(S, encoded)],
        ['reason', reason], ['sources', sources === false || sources === S.NIL ? sources : unavailableSource]]),
      toolResult: { id, name, text, isError: isError || unavailable, bytes, source: unavailable || sources === S.NIL ? false : sources },
    };
  }

  function normalize(kind: string, value: SchemeValue, who: string, replay = false): Pick<Entry, 'data' | 'message' | 'toolReply' | 'toolResult'> {
    if (kind === 'message') {
      const m = message(value, who), { role, text, source } = m;
      // The live provenance handle is opaque and never crosses the persistence boundary.
      // Replayed user text does not acquire the trust granted to a newly typed prompt.
      const stored = source === false || source === importedSource || source === replayedSource || source === compactedSource
        || source === historySource ? source : unavailableSource;
      if (replay) m.source = source === false && role === 'user' ? replayedSource : stored;
      else if (toolHistoryOf(source)) m.source = unavailableSource;
      return { data: messageData(role, text, stored), message: m };
    }
    if (kind === 'reply') {
      const f = fields(value, who), reason = symbol(f.get('reason'), who);
      if (!REPLY_REASONS.has(reason)) throw error(`${who}: invalid reply stop reason`);
      const text: string = S.str(f.get('text'), who);
      const persisted = f.get('tool-layout');
      f.delete('tool-layout');
      const toolReply = reason === 'tools' ? normalizeToolReply(f, text, providerReplies.get(value), replay ? persisted : undefined, who) : undefined;
      // A condition can contain live continuations, transport details, or credentials.
      if (f.has('condition')) f.set('condition', f.get('condition') !== false);
      return { data: copyDatum(alist([...f]), who), toolReply,
        message: reason === 'done' && text ? { role: 'assistant', text, source: false } : undefined };
    }
    if (kind === 'result') return normalizeToolResult(value, who);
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
    const entry: Entry = { id: randomUUID(), parent: head(s), kind, ...payload };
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
  function markTyped(value: SchemeValue, text: string) {
    typedPrompts.set(value, text);
    return value;
  }
  function* append(handle: SchemeValue, kind: string, data: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-append!', s = getSession(handle, who);
    if (kind === 'compact') throw error(`${who}: append compactions with ai-compact!`);
    return yield* write(s, who, function* () {
      const payload = normalize(kind, data, who);
      const typed = kind === 'message' && payload.message?.role === 'user' && payload.message.source === false
        && typedPrompts.get(data) === payload.message.text;
      if (typed) typedPrompts.delete(data);
      return yield* save(s, kind, typed ? { ...payload, typed: true } : payload, who);
    });
  }
  function cutIndex(s: Session, id: string, who: string) {
    const cut = s.index.get(id);
    if (cut === undefined || cut < (s.compaction?.cut ?? -1)) throw error(`${who}: cut is not in this session's retained range`);
    let start = cut;
    while (s.log[start]?.kind === 'result' || s.log[start]?.kind === TOOL_APPROVAL) start--;
    const end = toolGroupEnd(s.log, start);
    if (end !== undefined && cut < end) throw error(`${who}: cannot cut inside a tool call/result group`);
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
      if (s.id !== sessionId || id === s.parent || parent !== head(s) || s.index.has(id))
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
  L.defvar('ai-sub-agent-spawn-hook', S.NIL, 'Guard (parent-session child-label) before a fork. Return #f to pass or (deny reason) to veto.');
  blocking('ai-session', 'label parent-entry persist', 'Create an empty session. PARENT-ENTRY is #f or a public entry to branch from; PERSIST is #f or a procedure receiving a detached entry alist. A #f result or an error fails the save.',
    function* ([label, parentEntry, persist]) { return yield* create(S.str(label, 'ai-session'), parentEntry, persist); });
  blocking('ai-fork!', 'session label', 'Fork at the head of SESSION. The child starts empty, without inherited persistence, grants or resources.',
    function* ([handle, label]) { return yield* fork(handle, S.str(label, 'ai-fork!')); });
  blocking('ai-session-replay', 'label entries [persist]', 'Reconstruct one session from persisted public entries in log order, without saving them again or trusting replayed text as freshly typed.',
    function* ([label, input, persist = false]) { return yield* replay(S.str(label, 'ai-session-replay'), input, persist); });
  blocking('ai-append!', 'session kind data', 'Append an entry after persistence succeeds. Concurrent or reentrant appends to the same session are rejected.',
    function* ([handle, input, data]) {
      const kind = symbol(input, 'ai-append!');
      if (OWNER_ENTRIES.has(kind)) throw error('ai-append!: entry kind is reserved for the AI owner');
      return yield* append(handle, kind, data);
    });
  D('ai-session-label', 'session', 'Return the label of SESSION.', ([handle]) => label(handle));
  D('ai-history', 'session', 'Project messages and complete tool call/result groups, omitting failed replies and incomplete tool traffic.', ([handle]) => history(handle));
  D('ai-session-entries', 'session', 'Return detached copies of all entries, including compacted history, in log order.', ([handle]) => entries(handle));
  blocking('ai-session-close!', 'session [reason]', 'Close and cancel SESSION without deleting its log. Returns #t after closing or #f if already closed or called by its own job or writer. A job closing itself requests cancellation but does not wait for itself. An in-flight save outside a cancelled job may finish before the end hooks run.',
    function* ([handle, reason = intern('closed')]) { return yield* close(handle, reason); });
  blocking('ai-compact!', 'session cut summary', 'Append a summary of history through CUT (an entry or its ID), retaining the log and projecting the suffix.',
    function* ([handle, cut, summary]) { return yield* compact(handle, cut, summary); });
  blocking('ai-turn-next', 'session reply', 'Run the continuation guards for a successful reply. Never append or start another round.',
    function* ([handle, reply]) { return yield* turnNext(handle, reply); });

  return { isSession, assertOpen, label, append, create, history, entries, annotateToolReply, bindJob, bindRunningJob, typedExport, markTyped,
    isClosed: (handle: SchemeValue) => getSession(handle, 'AI session').closed,
    cursor: (handle: SchemeValue) => getSession(handle, 'AI session').log.length,
    onChange(listener: (session: SchemeValue) => void): void { listeners.add(listener); } };
}
