// Scheme-facing single rounds on edwind's cooperative scheduler and editor job registry.
import { MAX_PROMPT_BYTES, RoundDelta, isLoopback } from './models.mts';
import type { Backend, ChatMessage, ModelRequest, Models, RoundResult, ToolSpec, Usage } from './models.mts';
import { Aborted, jsonToScheme } from './threads.mts';
import type { SchemeGen, Thread } from './threads.mts';
import type { Client } from './session.mts';
import type { EdBuffer, SchemeValue, Server } from './main.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type DestinationMarker = { buffer: EdBuffer | null; pos: number | null; release(): void };
type Snapshot = { buffer: EdBuffer; start: number; end: number; revision: number; text: string };
type Destination = { kind: 'value' } | { kind: 'chat'; buffer: EdBuffer } | { kind: 'region'; snapshot: Snapshot };
type Event = { kind: 'start' } | { kind: 'text'; delta: string } | { kind: 'tool-call'; id: string; name: string; args: unknown }
  | { kind: 'usage'; usage: Usage } | { kind: 'stop'; reason: RoundResult['reason'] | 'cancelled' | 'error'; condition?: SchemeValue };
type Stop = Extract<Event, { kind: 'stop' }>;
type Ticket = PromiseWithResolvers<void>;
type JobState = { token: object; client: Client | null; ctx: EdJobContext; stream: Stream | null };
type Review = { client: Client; patch: string; snapshot: Snapshot; decision: PromiseWithResolvers<boolean>; reviewer: Thread | null };
class Stream {
  readonly id: number;
  readonly state: JobState;
  readonly backend: Backend;
  readonly model: string | false;
  readonly scope: () => SchemeValue;
  producer: Gen<RoundResult> | null;
  started = false;
  reading = false;
  tail: Event[] = [];
  tailAt = 0;
  constructor(id: number, state: JobState, backend: Backend, model: string | false, scope: () => SchemeValue, producer: Gen<RoundResult>) {
    this.id = id; this.state = state; this.backend = backend; this.model = model; this.scope = scope; this.producer = producer;
  }
  __print() { return `#<ai-stream ${this.id}>`; }
  close() {
    if (this.producer) { this.producer.return(undefined!); this.producer = null; }
    const stop: Stop = { kind: 'stop', reason: 'cancelled' };
    this.tail = this.started ? [stop] : [{ kind: 'start' }, stop];
    this.tailAt = 0;
  }
}

const MAX_JOBS = 32, MAX_SESSION_JOBS = 8, REVIEW_LIMIT = 16 * 1024;
const TOOLS_LIMIT = 64, SCHEMA_LIMIT = 128 * 1024;
const REQUEST_CANCEL = Object.freeze({ __print: () => '#<ai-cancel>' });

export function installAi(server: Server, models: Models) {
  const { Ed, L, threads } = server, { S } = L;
  const current = new WeakMap<Thread, JobState>();
  const lanes = new Map<unknown, Ticket[]>();
  const snapshots = new WeakMap<object, Snapshot>();
  const destinations = new WeakMap<object, Destination>();
  const chatWriters = new WeakSet<EdBuffer>();
  const reviews = new Map<EdBuffer, Review>();
  let pending = 0, requestId = 0;
  const intern = (s: string): SchemeValue => S.intern(s);
  const alist = (rows: [string, SchemeValue][]): SchemeValue => S.listOf(rows.map(([k, v]) => S.cons(intern(k), v)));
  const error = (message: string) => new S.SchemeError('user-error', message, []);
  const alive = (buffer: EdBuffer) => Ed.E.buffers.includes(buffer);
  const appendAt = (marker: DestinationMarker, text: string) => {
    const { buffer, pos } = marker;
    if (!buffer || pos === null || !alive(buffer) || !text) return;
    const saved = buffer.pt;
    Ed.replaceText(buffer, pos, pos, text);
    buffer.pt = saved;
  };
  const textName = (value: SchemeValue, who: string) => value instanceof S.Sym ? value.name : S.str(value, who);
  const cancelToken = () => Object.freeze(Object.create(REQUEST_CANCEL));
  const D = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue, gen?: (argv: SchemeValue[]) => SchemeGen) => {
    const proc = L.D(name, args, doc, fn); proc.where = 'server';
    if (gen) proc.gen = gen;
  };
  const blocking = (name: string, args: string, doc: string, gen: (argv: SchemeValue[]) => SchemeGen) => D(name, args, doc, () => { throw error(`${name}: cannot wait here`); }, gen);
  const checkTarget = (snap: Snapshot) => {
    if (!alive(snap.buffer) || snap.buffer.ver !== snap.revision) throw error('AI rewrite discarded: the buffer changed or was closed');
    Ed.checkRO(snap.buffer);
  };
  const readFields = (value: SchemeValue, who: string): Map<string, SchemeValue> => {
    const fields = new Map<string, SchemeValue>();
    for (const p of S.arr(value)) {
      if (!(p instanceof S.Pair) || !(p.car instanceof S.Sym)) throw error(`${who}: expected an alist with symbol keys`);
      fields.set(p.car.name, p.cdr);
    }
    return fields;
  };
  const jobState = (who: string) => {
    const t = threads.current;
    const state = t && current.get(t);
    if (!state) throw error(`${who}: run this inside ai-start`);
    state.ctx.throwIfCancelled();
    return state;
  };
  const notifyChunk = function* (stream: Stream, delta: string): Gen<void> {
    try {
      for (const hook of L.hookFns('ai-chunk-hook')) {
        try { yield* S.applyG(L.toFn(hook), [stream.id, delta, stream.scope()]); }
        catch (e) {
          if (stream.state.ctx.cancelled || e instanceof S.Unwind || e instanceof S.Interrupt) throw e;
          server.log.warn('ai', { event: 'chunk hook failed', request: stream.id });
          stream.state.client?.send({ t: 'msg', level: 'warn', text: 'ai-chunk-hook failed; the reply was not changed' });
        }
      }
    } catch (e) {
      if (stream.state.ctx.cancelled || e instanceof S.Unwind || e instanceof S.Interrupt) throw e;
      server.log.warn('ai', { event: 'invalid chunk hook list', request: stream.id });
      stream.state.client?.send({ t: 'msg', level: 'warn', text: 'Invalid ai-chunk-hook; the reply was not changed' });
    }
  };

  function start(name: string, fn: (token: object) => SchemeGen, key: unknown) {
    const parent = threads.current, client = parent?.client?.kind === 'frame' ? parent.client : null;
    const buffer = Ed.E.current;
    const lane = key === false ? undefined : lanes.get(key) ?? [];
    if (pending >= MAX_JOBS || (lane && lane.length >= MAX_SESSION_JOBS)) throw error('AI job queue is full');
    const ticket = lane && Promise.withResolvers<void>();
    if (lane && ticket) {
      if (!lane.length) { lanes.set(key, lane); ticket.resolve(); }
      lane.push(ticket);
    }
    pending++;
    let started = false, freed = false;
    const release = () => {
      if (freed) return;
      freed = true; pending--;
      if (!lane || !ticket) return;
      const i = lane.indexOf(ticket);
      lane.splice(i, 1);
      if (!lane.length) lanes.delete(key);
      else if (i === 0) lane[0].resolve();
    };
    let job: EdJob<SchemeValue>;
    try {
      job = Ed.jobs.start({ name, kind: 'ai' }, async (ctx: EdJobContext) => {
        started = true;
        try {
          if (ticket && lane![0] !== ticket) {
            ctx.progress({ message: 'Queued for session' });
            const cancelled = Promise.withResolvers<void>();
            ctx.onCancel(cancelled.resolve);
            await Promise.race([ticket.promise, cancelled.promise]);
          }
          ctx.throwIfCancelled();
          ctx.progress({ message: 'Running' });
          const state: JobState = { token: cancelToken(), ctx, client, stream: null };
          const thread = threads.spawn(function* (t) {
            current.set(t, state);
            try { return yield* fn(state.token); }
            finally {
              state.stream?.close(); state.stream = null;
              current.delete(t);
            }
          }, { name, buffer, by: { kind: 'agent', agent: name }, debugOnError: false });
          ctx.onCancel(() => { thread.kill(); return thread.done.then(() => {}, () => {}); });
          try { return await thread.done; }
          catch (e) { if (e instanceof Aborted) job.cancel(); throw e; }
        } finally { release(); }
      });
    } catch (e) { release(); throw e; }
    void job.promise.then(undefined, () => { if (!started) release(); });
    return job;
  }

  function* next(stream: Stream): Gen<Event | false> {
    if (!stream.producer && stream.tailAt >= stream.tail.length) return false;
    if (!stream.producer && stream.state.stream !== stream) return stream.tail[stream.tailAt++] ?? false;
    if (jobState('ai-next') !== stream.state || stream.reading) throw error('ai-next: the stream has one reader in its owning job');
    if (!stream.started) { stream.started = true; return { kind: 'start' }; }
    if (!stream.producer) {
      const event = stream.tail[stream.tailAt++];
      if (event?.kind === 'stop') stream.state.stream = null;
      return event ?? false;
    }
    const producer = stream.producer;
    stream.reading = true;
    try {
      let step = producer.next();
      while (!step.done) {
        if (step.value instanceof RoundDelta) {
          const { text } = step.value;
          stream.state.ctx.write(text); stream.state.ctx.progress({ message: 'Writing' });
          yield* notifyChunk(stream, text);
          stream.state.ctx.throwIfCancelled();
          return { kind: 'text', delta: text };
        }
        let value;
        try { value = yield step.value; }
        catch (e) { step = producer.throw(e); continue; }
        step = producer.next(value);
      }
      stream.producer = null;
      const { calls, reason, usage } = step.value;
      for (const call of calls) stream.tail.push({ kind: 'tool-call', id: call.callId, name: call.name, args: call.input });
      if (usage) stream.tail.push({ kind: 'usage', usage });
      stream.tail.push({ kind: 'stop', reason });
      return stream.tail[stream.tailAt++];
    } catch (e) {
      if (stream.state.ctx.cancelled || e instanceof S.Unwind || e instanceof S.Interrupt) throw e;
      producer.return(undefined!);
      stream.producer = null;
      stream.state.stream = null;
      return { kind: 'stop', reason: e instanceof S.SchemeError && e.kind === 'cancelled' ? 'cancelled' : 'error',
        condition: e instanceof S.SchemeError ? e : error('AI transport failed') };
    } finally { stream.reading = false; }
  }

  function eventValue(stream: Stream, event: Event) {
    const fields: [string, SchemeValue][] = [['kind', intern(event.kind)], ['request-id', stream.id]];
    switch (event.kind) {
      case 'start': fields.push(['backend', stream.backend.name], ['model', stream.model]); break;
      case 'text': fields.push(['delta', event.delta]); break;
      case 'tool-call': fields.push(['id', event.id], ['name', event.name], ['arguments', jsonToScheme(S, event.args)]); break;
      case 'usage': fields.push(['usage', jsonToScheme(S, event.usage)]); break;
      case 'stop': fields.push(['reason', intern(event.reason)], ['condition', event.condition ?? false]); break;
    }
    return alist(fields);
  }

  function request(messages: SchemeValue, specs: SchemeValue, backend: SchemeValue, options: SchemeValue, token: SchemeValue) {
    const state = jobState('ai-request');
    if (token !== state.token || state.stream) throw error('ai-request: use this job’s cancel value and finish its current round first');
    const b = models.backendNamed(backend, 'ai-request');
    const fields = readFields(options, 'ai-request options');
    const remote = !isLoopback(b.endpoint);
    const msg: ChatMessage[] = [], tools: ToolSpec[] = [];
    let bytes = 0;
    for (const m of S.arr(messages)) {
      const f = readFields(m, 'ai-message'), role = textName(f.get('role'), 'ai-message'), content = S.str(f.get('text'), 'ai-message');
      if (role !== 'system' && role !== 'user' && role !== 'assistant') throw error('ai-message: role must be system, user or assistant');
      if (remote && (role !== 'user' || f.get('source') !== false)) throw error('AI request refused: remote recipients only receive unsourced user prompts');
      bytes += Buffer.byteLength(content);
      if (bytes > MAX_PROMPT_BYTES || msg.length >= 1024) throw error('AI request exceeded its message budget');
      msg.push({ role, content });
    }
    if (!msg.length) throw error('ai-request: no messages');
    let schemaBytes = 0, schemaNodes = 0;
    const encode = (v: SchemeValue, depth = 0): unknown => {
      if (depth > 32 || ++schemaNodes > 8192) throw error('AI tool schema is too complex');
      if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return v;
      if (v instanceof S.Sym) return v.name;
      if (v === S.NIL) return [];
      if (Array.isArray(v)) return v.map(item => encode(item, depth + 1));
      if (v instanceof Map) return Object.fromEntries([...v].map(([key, item]) => [textName(key, 'AI schema key'), encode(item, depth + 1)]));
      if (v instanceof S.Pair && S.isList(v)) {
        const items = S.arr(v);
        if (items.every((p: SchemeValue) => p instanceof S.Pair && p.car instanceof S.Sym))
          return Object.fromEntries(items.map((p: SchemeValue) => [p.car.name, encode(p.cdr, depth + 1)]));
        return items.map((item: SchemeValue) => encode(item, depth + 1));
      }
      throw error('AI tool spec: schema must be JSON data');
    };
    for (const spec of S.arr(specs)) {
      if (remote) throw error('AI request refused: tool specs are only sent to loopback in this step');
      const f = readFields(spec, 'AI tool spec'), name = textName(f.get('name'), 'AI tool spec');
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || tools.some(t => t.name === name) || tools.length >= TOOLS_LIMIT) throw error('Invalid or duplicate AI tool spec name');
      const description = f.has('description') ? S.str(f.get('description'), 'AI tool description') : '';
      const schema = f.has('schema') ? encode(f.get('schema')) : { type: 'object', properties: {} };
      if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !('type' in schema) || schema.type !== 'object') throw error('AI tool spec: expected a JSON object schema');
      schemaBytes += Buffer.byteLength(JSON.stringify(schema)) + Buffer.byteLength(description);
      if (schemaBytes > SCHEMA_LIMIT) throw error('AI request exceeded its tool spec budget');
      tools.push({ name, description, inputSchema: schema });
    }
    const choice = fields.get('tier'), selectedModel = fields.get('model');
    const { model, tier } = models.resolve(b, choice instanceof S.Sym ? choice.name : choice, selectedModel instanceof S.Sym ? selectedModel.name : selectedModel);
    const req: ModelRequest = { model, tier, messages: msg, tools, caller: 'ai' };
    const tokens = fields.get('max-tokens'), temperature = fields.get('temperature');
    if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) req.maxTokens = tokens;
    if (typeof temperature === 'number' && Number.isFinite(temperature)) req.temperature = temperature;
    const endpoint = b.endpoint, session = fields.get('session') ?? false;
    const stream = new Stream(++requestId, state, b, model ?? false, () => alist([['recipient', endpoint], ['session', session]]), models.singleRoundG(b, req));
    state.stream = stream;
    state.ctx.progress({ message: 'Thinking' });
    return stream;
  }

  function* review(state: JobState, snapshot: Snapshot, replacement: string): Gen<boolean> {
    checkTarget(snapshot);
    const b = snapshot.buffer, client = state.client;
    if (!client || client.closed) throw error('AI rewrite needs a live calling frame');
    if (snapshot.text === replacement) return false;
    if (reviews.has(b)) throw error('An AI rewrite is already awaiting review in this buffer');
    if (snapshot.text.length + replacement.length > REVIEW_LIMIT) throw error('AI rewrite exceeded the review size limit');
    const patch: string = Ed.aiRewriteDiff(b.name, snapshot.text, replacement, snapshot.start);
    const decision = Promise.withResolvers<boolean>();
    const proposal: Review = { client, patch, snapshot, decision, reviewer: null };
    reviews.set(b, proposal);
    state.ctx.progress({ message: 'Awaiting M-x ai-review-rewrite' });
    client.send({ t: 'msg', level: 'info', text: 'AI rewrite ready: M-x ai-review-rewrite in the target buffer' });
    try {
      const approved = yield new S.Block(decision.promise, 'AI rewrite approval');
      if (approved !== true) return false;
      state.ctx.throwIfCancelled();
      checkTarget(snapshot);
      Ed.applyBackgroundEdit(b, snapshot.start, snapshot.end, replacement);
      return true;
    } finally {
      reviews.delete(b);
      if (proposal.reviewer?.ask) proposal.reviewer.interrupt(new S.SchemeError('quit', 'AI rewrite withdrawn', []));
    }
  }

  function* collect(stream: Stream, dest: Destination): Gen<SchemeValue> {
    if (stream.started) throw error('ai-collect needs a stream that has not been read');
    if (dest.kind === 'region') checkTarget(dest.snapshot);
    const fragments: string[] = [], calls: SchemeValue[] = [];
    let usage: SchemeValue = false, stop: Stop | undefined, applied = false;
    const state = stream.state, chat = dest.kind === 'chat' ? dest.buffer : null;
    let marker: DestinationMarker | null = null;
    if (chat) {
      if (!alive(chat) || chatWriters.has(chat)) throw error('AI chat buffer is closed or already streaming');
      Ed.checkRO(chat); chatWriters.add(chat);
    }
    try {
      for (;;) {
        const event = yield* next(stream);
        if (!event) break;
        switch (event.kind) {
          case 'start':
            if (chat) {
              const at = chat.rope.length;
              marker = new Ed.Marker(chat, at, 'after').set(chat, at);
              appendAt(marker!, `${at ? '\n\n' : ''}Assistant (${stream.backend.name}):\n`);
            }
            break;
          case 'text': {
            fragments.push(event.delta);
            if (marker) appendAt(marker, event.delta);
            break;
          }
          case 'tool-call': calls.push(eventValue(stream, event)); break;
          case 'usage': usage = jsonToScheme(S, event.usage); break;
          case 'stop': stop = event; break;
        }
      }
      if (!stop) throw error('AI stream ended without a stop');
      const text = fragments.join('');
      if (dest.kind === 'region' && stop.reason === 'done' && text.length) applied = yield* review(state, dest.snapshot, text);
      return alist([['text', text], ['calls', S.listOf(stop.reason === 'tools' ? calls : [])], ['usage', usage],
        ['reason', intern(stop.reason)], ['condition', stop.condition ?? false], ['applied', applied]]);
    } finally {
      if (chat) { marker?.release(); chatWriters.delete(chat); }
      if (state.stream === stream) { stream.close(); state.stream = null; }
    }
  }

  L.defvar('ai-chunk-hook', S.NIL, 'Observe (request-id delta scope) before an AI text delta is delivered. Return values are ignored.');
  D('ai-message', 'role text [source]', 'Make an AI message. SOURCE is local provenance, never sent to the model.', ([role, value, source = false]) =>
    alist([['role', intern(textName(role, 'ai-message'))], ['text', S.str(value, 'ai-message')], ['source', source]]));
  D('ai-start', 'label procedure [session]', 'Run PROCEDURE with a cancel value in an owner-side editor job. Non-false SESSION is a FIFO identity.', ([label, proc, session = false]) => {
    const fn = S.proc(proc, 'ai-start');
    return start(S.str(label, 'ai-start'), token => S.applyG(fn, [token]), session);
  });
  D('ai-job-active?', 'job', 'Whether JOB is running, queued or waiting; #f means no job.', ([job]) => job !== false && L.call('job-status', [job]) === intern('running'));
  D('%ai-destination-write', 'marker delta', 'Deliver a delta at an existing gptel destination marker.', ([marker, delta]) => {
    if (!(marker instanceof Ed.Marker)) throw error('Expected a destination marker');
    appendAt(marker, S.str(delta, '%ai-destination-write'));
    return S.UNSPEC;
  });
  D('%ai-withdraw-review', '', 'Withdraw an AI review when its target buffer closes.', () => {
    reviews.get(Ed.E.current)?.decision.resolve(false);
    return S.UNSPEC;
  });
  L.addHook('kill-buffer-hook', intern('%ai-withdraw-review'));
  const wait = L.fnOrNull(intern('job-wait'));
  wait.gen = function* ([job]: SchemeValue[]): SchemeGen {
    if (!L.call('job?', [job])) throw error('job-wait: expected an editor job');
    return yield new S.Block(job.promise, 'an editor job');
  };
  D('ai-request', 'messages tool-specs backend options cancel', 'Make a pull stream for one model round. Read it with ai-next in the same ai-start job.', ([msg, specs, b, opts, token]) => request(msg, specs, b, opts, token));
  blocking('ai-next', 'stream', 'Read the next event alist, or #f after the stop event.', function* ([value]) {
    if (!(value instanceof Stream)) throw error('ai-next: expected an AI stream');
    const event = yield* next(value);
    return event && eventValue(value, event);
  });
  blocking('ai-collect', 'stream destination', 'Collect one round and deliver it to DESTINATION. Calls are returned only on a tools stop.', function* ([stream, dest]) {
    const d = destinations.get(dest);
    if (!(stream instanceof Stream) || !d) throw error('ai-collect: expected a stream and a destination');
    return yield* collect(stream, d);
  });
  D('ai-region', 'buffer start end', 'Snapshot a live BUFFER at one-based offsets [START, END).', ([buf, from, to]) => {
    const buffer = Ed.toBuffer(buf), start = S.num(from, 'ai-region') - 1, end = S.num(to, 'ai-region') - 1;
    if (!alive(buffer) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > buffer.rope.length) throw error('ai-region: invalid live buffer range');
    const text = buffer.rope.slice(start, end), revision = buffer.ver;
    const snapshot = alist([['text', text], ['buffer', buffer], ['start', from], ['end', to], ['revision', revision], ['source', buffer.file || buffer.name]]);
    snapshots.set(snapshot, { buffer, start, end, revision, text });
    return snapshot;
  });
  D('ai-destination', 'kind target', 'Make a value (#f), chat (buffer) or region (ai-region snapshot) destination.', ([kind, target]) => {
    const handle = Object.freeze({ __print: () => '#<ai-destination>' });
    if (kind === intern('value') && target === false) destinations.set(handle, { kind: 'value' });
    else if (kind === intern('chat')) destinations.set(handle, { kind: 'chat', buffer: Ed.toBuffer(target) });
    else if (kind === intern('region') && snapshots.has(target)) destinations.set(handle, { kind: 'region', snapshot: snapshots.get(target)! });
    else throw error('ai-destination: expected value, chat or region with its corresponding target');
    return handle;
  });
  blocking('%ai-review-rewrite', '', 'Review a pending AI rewrite from this frame in its target buffer.', function* () {
    const thread = threads.current, b = Ed.E.current, proposal = reviews.get(b);
    if (!proposal || !thread?.client || proposal.client !== thread.client || proposal.reviewer) throw error('No pending AI rewrite for this frame and buffer');
    proposal.reviewer = thread;
    let approved = false;
    try {
      checkTarget(proposal.snapshot);
      const answer: unknown = yield* threads.askG(thread, 'ai-rewrite', 'Apply this AI rewrite? (yes or no; C-v/M-v scroll) ', undefined, undefined, proposal.patch);
      approved = reviews.get(b) === proposal && !!answer && typeof answer === 'object'
        && 'review' in answer && answer.review === true && 'approved' in answer && answer.approved === true;
    } finally { proposal.decision.resolve(approved); }
    return approved;
  });
  server.onDisconnect(client => {
    for (const proposal of reviews.values()) if (proposal.client === client) proposal.decision.resolve(false);
  });
}
