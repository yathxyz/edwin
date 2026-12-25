// pi agents (scm/pi.scm): Edwin's AI is a pi-agent-core Agent per session, on the model layer of models.mts.
//
// gptel sent a prompt and streamed one answer. A pi session keeps a conversation, runs the agent loop (model call,
// tool calls, model call, …), takes steering while it runs and can change backend and model between runs.
// Only loopback sees conversation history or tools. The loop is pi-agent-core's; what is Edwin's:
//
// - Model calls go through Models.agentStream: the gate, the deadline, the credential rules, usage.jsonl.
// - Tools are Scheme procedures (define-pi-tool). pi-agent-core calls them from outside the Scheme threads, so each
//   run has one Scheme thread, attributed to the agent `pi:<session>`, that drains the run's queue: agent events
//   for the chat buffer, tool calls, and confirmations. Every Scheme effect of a run (text streaming into the
//   buffer, a tool's edit) is that thread's, so every frame sees it and undo-writer undoes it.
// - Every outgoing request passes the shared AI disclosure boundary; effectful tools get one exact,
//   frame-owned review on the Scheme thread, immediately before running the snapshotted procedure.
// - A session's messages are saved after each run in <stateDir>/pi/<name>.json (mode 0600) and loaded again by
//   %pi-session with the same name.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Aborted, jsonToScheme } from './threads.mts';
import { canonicalJson, copyJson, isJsonObject } from './ai-tool-schema.mts';
import type { JsonObject } from './ai-tool-schema.mts';
import { isLoopback, tellG } from './models.mts';
import type { Server, Lisp, EdBuffer, SchemeValue } from './main.mts';
import type { Backend, Models, PiAssistant } from './models.mts';
import type { SchemeGen, Thread } from './threads.mts';

type Scheme = Lisp['S'];
type PrimFn = (args: SchemeValue[]) => SchemeValue;
type PrimGen = (args: SchemeValue[]) => SchemeGen;

/* pi-agent-core's shapes, the parts this file builds and reads. */
interface PiAgentTool {
  name: string; label: string; description: string; parameters: object;
  execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: { type: 'text'; text: string }[]; details: unknown; isError?: boolean }>;
}
interface PiAgentEvent { type: string; assistantMessageEvent?: { type: string; delta?: string }; message?: WireMessage; toolName?: string; result?: { content?: { text?: string }[] }; isError?: boolean }
interface PiAgent {
  state: { messages: unknown[] };
  subscribe(fn: (e: PiAgentEvent) => void): () => void;
  prompt(message: PiUserMessage): Promise<void>;
  steer(m: PiUserMessage): void; abort(): void;
}
type AgentCtor = new (o: Record<string, unknown>) => PiAgent;
let agentCtor: Promise<AgentCtor> | null = null;
const loadAgent = () => (agentCtor ??= import('@earendil-works/pi-agent-core').then(m => m.Agent as unknown as AgentCtor));

type PiUserMessage = { role: 'user'; content: string; timestamp: number };
type WireMessage = { role: string; content: unknown; toolCallId?: string };
type FileGrants = ReadonlyMap<string, string>;
type ToolAccess = { scope: SchemeValue; files?: Map<string, string> };
type ToolResult = { text: string; error: boolean };
type ToolCall = { id: string; tool: SchemeTool; args: JsonObject; encoding: string };
type Prepared = ReturnType<Server['aiBoundary']['prepareLegacy']> extends Generator<unknown, infer T, unknown> ? T : never;
/* One job for a run's Scheme thread. */
type Job =
  | { kind: 'event'; name: string; data: Record<string, unknown> }
  | { kind: 'tool'; call: ToolCall; signal?: AbortSignal; resolve: (r: ToolResult) => void }
  | { kind: 'request'; messages: WireMessage[]; signal?: AbortSignal; result: PromiseWithResolvers<Prepared> }
  | { kind: 'sent'; prepared: Prepared; reason: string; signal?: AbortSignal; result: PromiseWithResolvers<void> }
  | { kind: 'end'; error: unknown };
/* A tool defined in Scheme: PARAMS is ((name type "description") …), all required; type is string, number,
   integer or boolean. */
interface SchemeTool { name: string; description: string; params: [string, string, string][]; proc: SchemeValue; confirm: boolean; builtin: boolean }

class Queue<T> {
  declare items: T[]; declare waiter: ((x: T) => void) | null;
  constructor() { this.items = []; this.waiter = null; }
  push(x: T) { const w = this.waiter; if (w) { this.waiter = null; w(x); } else this.items.push(x); }
  next(): Promise<T> { return this.items.length ? Promise.resolve(this.items.shift()!) : new Promise(r => { this.waiter = r; }); }
}

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SCHEME_TOOLS = new Set(['eval_scheme', 'image_define']);
const READ_TOOLS = new Set(['list_buffers', 'read_buffer', 'grep_notes', 'apropos', 'describe', 'read_source', 'image_log', 'image_generations']);
const resultError = (text: string): ToolResult => ({ text, error: true });
const reviewQuote = (value: unknown) => JSON.stringify(value, null, 2)
  .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, c => c === '\n' ? c :
    c.split('').map(x => `\\u${x.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
const userMessage = (content: string): PiUserMessage => ({ role: 'user', content, timestamp: Date.now() });
const noFiles: FileGrants = new Map();
const hasToolTraffic = (raw: unknown) => {
  const m = raw as WireMessage | null;
  return m?.role === 'toolResult' || m?.role === 'assistant' && Array.isArray(m.content) &&
    m.content.some(block => block?.type === 'toolCall');
};
export const SESSION_DIR = 'pi';

export class Session {
  declare name: string; declare backend: Backend; declare model: string | null; declare tier: string;
  declare system: string; declare agent: PiAgent | null; declare thread: Thread | null; declare queue: Queue<Job> | null;
  job: EdJob<SchemeValue> | null = null;
  principal: Thread | null = null;
  steer: ((text: string) => void) | null = null;
  declare messages: unknown[];
  constructor(name: string, backend: Backend, tier: string, model: string | null, system: string, messages: unknown[]) {
    this.name = name; this.backend = backend; this.tier = tier; this.model = model; this.system = system;
    this.agent = null; this.thread = null; this.queue = null; this.messages = messages;
  }
  get running() { return !!this.thread && this.thread.alive; }
  __print() { return `#<pi-session ${this.name}>`; }
  toString() { return this.__print(); }
  toJSON() { return this.__print(); }
}

export class Agents {
  declare server: Server; declare models: Models; declare L: Lisp; declare S: Scheme;
  declare tools: Map<string, SchemeTool>; declare sessions: Map<string, Session>; declare dir: string;
  private toolAccess = new WeakMap<Thread, ToolAccess>();
  private liveOutput = new WeakMap<WireMessage, FileGrants>();
  constructor(server: Server) {
    this.server = server; this.models = server.models; this.L = server.L; this.S = server.L.S;
    this.tools = new Map(); this.sessions = new Map();
    this.dir = path.join(server.cfg.stateDir, SESSION_DIR);
  }
  file(name: string) { return path.join(this.dir, name + '.json'); }
  save(s: Session) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = this.file(s.name) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ name: s.name, backend: s.backend.name, tier: s.tier, model: s.model, system: s.system, messages: s.messages }), { mode: 0o600 });
    fs.renameSync(tmp, this.file(s.name));
  }
  load(name: string): { backend?: string; tier?: string; model?: string | null; system?: string; messages?: unknown[] } | null {
    try { return JSON.parse(fs.readFileSync(this.file(name), 'utf8')); } catch (e) { return null; }
  }
  /* The session NAME: the live one, else the saved one, else a new one on BACKEND. */
  session(name: string, backend: Backend, tier: string, model: string | null, system: string): Session {
    const S = this.S;
    if (!NAME_RE.test(name)) throw new S.SchemeError('user-error', `pi: a session name is 1 to 64 of A-Z a-z 0-9 . _ -, not ${JSON.stringify(name)}`, []);
    const live = this.sessions.get(name); if (live) return live;
    const saved = this.load(name);
    const b = saved && saved.backend && this.models.backends.get(saved.backend) || backend;
    const s = new Session(name, b, saved?.tier || tier, saved ? saved.model ?? null : model, saved?.system ?? system, Array.isArray(saved?.messages) ? saved!.messages! : []);
    this.sessions.set(name, s);
    return s;
  }
  private catalogue(): SchemeTool[] {
    const enabled = this.L.get('ai-allow-model-scheme') === true;
    return [...this.tools.values()].filter(t => enabled || !SCHEME_TOOLS.has(t.name));
  }
  private isOwner(s: Session): boolean {
    const here = this.server.threads.current;
    return !!here && !!s.principal && here.client === s.principal.client && here.frame === s.principal.frame;
  }
  /* Bind the SDK's execute to one call captured before it handed off execution. The Scheme thread
     reviews and applies that same immutable call, rather than looking up its live registration. */
  private agentTool(t: SchemeTool, q: Queue<Job>, calls: Map<string, ToolCall>): PiAgentTool {
    const properties: Record<string, object> = Object.create(null);
    for (const [n, ty, d] of t.params) properties[n] = { type: ty, description: d };
    return {
      name: t.name, label: t.name, description: t.description,
      parameters: { type: 'object', properties, required: t.params.map(p => p[0]), additionalProperties: false },
      execute: async (id, args, signal) => {
        const call = calls.get(id);
        calls.delete(id);
        let r = resultError('The tool call did not match the issued operation.');
        if (signal?.aborted) r = resultError('The tool call was aborted.');
        else if (call?.tool === t && canonicalJson(copyJson(args)) === call.encoding)
          r = await new Promise<ToolResult>(resolve => q.push({ kind: 'tool', call, signal, resolve }));
        return { content: [{ type: 'text', text: r.text }], details: null, isError: r.error };
      },
    };
  }
  private bufferTarget(t: SchemeTool, args: JsonObject): EdBuffer | null {
    if (!t.builtin || t.name !== 'edit_buffer' && t.name !== 'read_buffer') return null;
    const b = this.server.Ed.E.buffers.find((buf: EdBuffer) => buf.name === args.name);
    if (!b) throw new this.S.SchemeError('user-error', 'The requested buffer is not open.', []);
    return b;
  }
  private fileGrant(scope: SchemeValue, file: string): string | null {
    try { return this.server.aiBoundary.checkLocalToolFile(scope, file); }
    catch { return null; }
  }
  private recordFile(access: ToolAccess, file: string, canonical: string) {
    (access.files ??= new Map()).set(file, canonical);
  }
  /* Run PROMPT in session S: the agent loop on pi-agent-core, its effects on an attributed Scheme thread. */
  run(s: Session, prompt: string, onEvent: SchemeValue, owner: EdBuffer | null, source: SchemeValue): Thread {
    const S = this.S, self = this;
    if (s.running) throw new S.SchemeError('user-error', `pi: session ${s.name} is running (pi-steer adds to it, pi-abort stops it)`, []);
    const b = this.models.requireUsable(s.backend, 'pi');
    const { model, tier } = this.models.resolve(b, s.tier, s.model);
    const q = new Queue<Job>();
    const handler = S.proc(onEvent, 'pi');
    const sym = (n: string) => S.intern(n);
    const cancelled = () => new S.SchemeError('cancelled', 'pi: aborted', []);
    const principal = s.principal = this.server.threads.current;
    const boundary = this.server.aiBoundary, endpoint = b.endpoint, remote = !isLoopback(endpoint);
    const tools = remote ? [] : this.catalogue();
    const toolMap = new Map(tools.map(t => [t.name, t])), calls = new Map<string, ToolCall>();
    const completedFiles = new Map<string, FileGrants>();
    const offersScheme = tools.some(t => SCHEME_TOOLS.has(t.name));
    const initial = userMessage(prompt), fresh = new WeakSet<object>([initial]);
    const history = sym('ai-history-source');
    let job: EdJob<SchemeValue>, context: EdJobContext | undefined, failure: { error: unknown } | null = null;
    s.queue = q;
    let sent = 0, scope: SchemeValue = false;
    const check = (signal?: AbortSignal) => {
      if (signal?.aborted || job.state === 'cancelled' || !thread.alive) throw cancelled();
      context?.throwIfCancelled();
      if (principal?.client?.closed || principal?.frame?.closed || owner && !self.server.Ed.E.buffers.includes(owner))
        throw new S.SchemeError('user-error', 'pi: the initiating frame or note closed', []);
      if (b.endpoint !== endpoint) throw new S.SchemeError('user-error', 'pi: the model recipient changed during the run', []);
    };
    const checkRequest = (signal?: AbortSignal) => {
      check(signal);
      if (offersScheme && self.L.get('ai-allow-model-scheme') !== true)
        throw new S.SchemeError('user-error', 'pi: Scheme tools were disabled during the run', []);
    };
    const progress = (message: string) => context?.progress({ message });
    const reviewOptions = (signal?: AbortSignal) => ({ key: q, check: () => check(signal), progress });
    const ev = (name: string, data: Record<string, unknown>) => q.push({ kind: 'event', name, data });
    const piModel = this.models.modelOf(b, { model, tier, messages: [], tools: [], caller: 'pi' });
    const start = loadAgent().then(Agent => {
      if (job.state === 'cancelled' || !thread.alive) return null;
      // A saved tool turn may contain file data or an answer derived from it. It has no
      // live grants after a restart, so do not reconstruct or replay that conversation.
      const replay = remote || s.messages.some(m => hasToolTraffic(m) && !self.liveOutput.has(m as WireMessage))
        ? [] : s.messages.filter(m => (m as WireMessage)?.role !== 'system');
      const agent = new Agent({
        // Tool declarations are runtime state, not something a saved system message can restore.
        initialState: { systemPrompt: remote ? '' : s.system, model: piModel,
          tools: tools.map(t => this.agentTool(t, q, calls)),
          messages: replay },
        toolExecution: 'sequential',
        streamFn: async (model: unknown, raw: { messages: WireMessage[] }, options?: Record<string, unknown>) => {
          const signal = options?.signal as AbortSignal | undefined;
          checkRequest(signal);
          // A provider that asks for an unknown tool cannot induce a replay, and no prior
          // steering prompt, answer, tool result, or tool declaration goes to a remote model.
          const messages = remote ? raw.messages.filter(m => fresh.has(m)) : raw.messages;
          const result = Promise.withResolvers<Prepared>();
          q.push({ kind: 'request', messages, signal, result });
          const prepared = await result.promise;
          let attempted = false;
          const checkSend = () => {
            checkRequest(signal);
            prepared.recheck();
            if (attempted) return;
            attempted = true;
            sent++;
            if (remote) for (const m of messages) fresh.delete(m);
          };
          const finish = (reason: string) => {
            if (!attempted || !thread.alive || signal?.aborted) return;
            const result = Promise.withResolvers<void>();
            q.push({ kind: 'sent', prepared, reason, signal, result });
            return result.promise;
          };
          const stream = await this.models.agentStream(b, 'pi', checkSend)(model, remote ? { messages } : raw, options)
            .catch(async e => { await finish('error'); throw e; });
          let ended: Promise<PiAssistant> | undefined;
          return {
            [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
            result: () => ended ??= stream.result().then(async msg => {
              await finish(msg.stopReason);
              return msg;
            }, async e => { await finish('error'); throw e; }),
          };
        },
        beforeToolCall: (ctx: { toolCall: { id: string; name: string; arguments: unknown }; args: unknown;
          assistantMessage: { content: { type: string; id?: string }[] } }, signal?: AbortSignal) => {
          check(signal);
          const { id, name } = ctx.toolCall, tool = toolMap.get(name);
          if (!tool || !id || calls.has(id) ||
              ctx.assistantMessage.content.filter(c => c.type === 'toolCall' && c.id === id).length !== 1)
            return { block: true, reason: 'The tool call was not uniquely issued.' };
          try {
            const args = copyJson(ctx.args), encoding = canonicalJson(args);
            if (!isJsonObject(args) || canonicalJson(copyJson(ctx.toolCall.arguments)) !== encoding)
              return { block: true, reason: 'The tool arguments changed during validation.' };
            calls.set(id, { id, tool, args, encoding });
            return undefined;
          } catch { return { block: true, reason: 'The tool arguments are not complete bounded JSON.' }; }
        },
      });
      s.agent = agent;
      s.steer = text => {
        const m = userMessage(text);
        fresh.add(m);
        agent.steer(m);
      };
      let begun = false;
      agent.subscribe(e => {
        if (e.type === 'message_end' && e.message) {
          if (e.message.role === 'assistant') self.liveOutput.set(e.message, noFiles);
          else if (e.message.role === 'toolResult') {
            const id = e.message.toolCallId ?? '';
            self.liveOutput.set(e.message, completedFiles.get(id) ?? noFiles);
            completedFiles.delete(id);
          }
        }
        if (sent && !begun && e.type === 'message_start' && e.message?.role === 'assistant') {
          begun = true; ev('begin', {});
        } else if (e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta') ev('text', { delta: e.assistantMessageEvent.delta || '' });
        else if (e.type === 'tool_execution_start') ev('tool-start', { name: e.toolName });
        else if (e.type === 'tool_execution_end') ev('tool-end', { name: e.toolName, error: !!e.isError, result: (e.result?.content || []).map(c => c.text || '').join('') });
      });
      return agent.prompt(initial).then(() => agent);
    });
    const modelDone = start.then(agent => {
      if (!agent || !thread.alive) return;
      const replies = agent.state.messages;
      if (sent) s.messages = remote ? [...s.messages, ...replies] : replies;
      const last = replies[replies.length - 1] as PiAssistant | undefined;
      q.push({ kind: 'end', error: last && last.role === 'assistant' && last.stopReason === 'error' ? new S.SchemeError('http-error', last.errorMessage || 'the model call failed', []) : last && last.role === 'assistant' && last.stopReason === 'aborted' ? cancelled() : null });
    }, e => q.push({ kind: 'end', error: e }));
    const thread = s.thread = this.server.threads.spawn(function* () {
      try {
        for (;;) {
          const job: Job = yield new S.Block(q.next(), `pi ${s.name}`);
          if (job.kind === 'end') {
            try { self.save(s); } catch (e) { self.server.log.warn('pi', { session: s.name, save: (e as Error).message }); }
            const usage = s.messages.filter(m => (m as PiAssistant).role === 'assistant').slice(-1)[0] as PiAssistant | undefined;
            if (job.error) {
              const error = job.error instanceof S.SchemeError ? job.error : new S.SchemeError('error', self.models.messageOf(job.error), []);
              failure = { error }; yield* tellG(self.server, principal, S.applyG(handler, [sym('error'), error])); return false;
            }
            yield* tellG(self.server, principal, S.applyG(handler, [sym('done'), jsonToScheme(S, { model, tier, 'input-tokens': usage?.usage?.input || 0, 'output-tokens': usage?.usage?.output || 0, messages: s.messages.length })]));
            return true;
          }
          if (job.kind === 'event') {
            if (job.name === 'text') { context?.write(job.data.delta as string); context?.progress({ message: 'Writing' }); }
            else if (job.name === 'tool-start') context?.progress({ message: `Running ${job.data.name}` });
            else if (job.name === 'tool-end') context?.progress({ message: 'Thinking' });
            yield* S.applyG(handler, [sym(job.name), jsonToScheme(S, job.data)]); continue;
          }
          if (job.kind === 'request') {
            try {
              const check = () => checkRequest(job.signal);
              check();
              if (!job.messages.length || !sent && !job.messages.includes(initial))
                throw new S.SchemeError('user-error', 'pi: no new authorized prompt for this model call', []);
              const input = job.messages.map(m => ({
                role: m.role === 'toolResult' ? 'assistant' : m.role,
                content: m.role === 'user' && typeof m.content === 'string' ? m.content : JSON.stringify(m),
                source: m === initial && source !== false ? source : fresh.has(m) ? undefined : history,
              }));
              const prepared = yield* boundary.prepareLegacy(principal, b, input,
                { check, progress, toolCount: tools.length, historical: sent > 0 && !remote });
              // A guard can veto, but a rewritten projection cannot authorize replay of different
              // SDK blocks (including tool calls and results); send only the exact checked transcript.
              if (prepared.messages.length !== input.length ||
                  prepared.messages.some((m, i) => m.role !== input[i].role || m.content !== input[i].content || m.toolHistory || m.images?.length))
                throw new S.SchemeError('user-error', 'pi: request hook changed the exact model context', []);
              const recheckFiles = () => {
                for (const m of job.messages) {
                  if (m.role !== 'toolResult') continue;
                  const grants = self.liveOutput.get(m);
                  if (!grants) throw new S.SchemeError('user-error', 'pi: tool history has no live provenance', []);
                  for (const [file, canonical] of grants)
                    if (boundary.checkLocalToolFile(prepared.scope, file) !== canonical)
                      throw new S.SchemeError('user-error', 'pi: a tool result source changed', []);
                }
              };
              recheckFiles();
              scope = prepared.scope;
              job.result.resolve({ ...prepared, recheck() { prepared.recheck(); recheckFiles(); } });
            } catch (e) {
              job.result.reject(e);
              if (context?.cancelled || e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) throw e;
            }
            continue;
          }
          if (job.kind === 'sent') {
            try {
              yield* boundary.finishLegacy(job.prepared, job.reason, () => check(job.signal));
              job.result.resolve();
            } catch (e) {
              job.result.reject(e);
              if (context?.cancelled || e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) throw e;
            }
            continue;
          }
          const { tool, args } = job.call;
          const access: ToolAccess = { scope };
          self.toolAccess.set(thread, access);
          try {
            const options = reviewOptions(job.signal);
            options.check();
            if (SCHEME_TOOLS.has(tool.name)) {
              if (typeof args.code !== 'string' || Object.keys(args).length !== 1)
                job.resolve(resultError('The code tool needs exactly one code argument.'));
              else job.resolve(yield* boundary.dispatchLegacyCode(principal, scope, tool.name, args.code, tool.proc, { ...options, id: job.call.id }));
              continue;
            }
            const target = self.bufferTarget(tool, args);
            const revision = target?.ver, file = target?.file || null;
            const canonical = file && boundary.checkLocalToolFile(scope, file);
            if (tool.confirm) {
              const preview = `Tool: ${tool.name}\nDescription: ${reviewQuote(tool.description)}\n` +
                (canonical ? `File: ${reviewQuote(canonical)}\n` : '') + `\nFinal arguments:\n${reviewQuote(args)}\n`;
              if (!(yield* boundary.reviewLegacy(principal, 'ai-tool', preview, options))) {
                job.resolve(resultError('The tool call was declined or could not be fully reviewed.')); continue;
              }
              options.check();
              if (target && (self.bufferTarget(tool, args) !== target || target.ver !== revision || (target.file || null) !== file ||
                  file && boundary.checkLocalToolFile(scope, file) !== canonical)) {
                job.resolve(resultError('The approved tool or its target changed before execution.')); continue;
              }
            }
            if (file && canonical) self.recordFile(access, file, canonical);
            const r = yield* self.server.Ed.asAgentG(S.applyG(tool.proc, [jsonToScheme(S, args)]));
            job.resolve({ text: typeof r === 'string' ? r : S.write(r), error: false });
          } catch (e) {
            if (context?.cancelled || e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) {
              job.resolve(resultError('The tool was interrupted.')); throw e;
            }
            job.resolve(resultError(`Error: ${self.models.messageOf(e)}`));
          } finally {
            if (access.files) completedFiles.set(job.call.id, access.files);
            self.toolAccess.delete(thread);
          }
        }
      } catch (e) {
        if (!context?.cancelled) throw e;
        if (owner && self.server.Ed.E.buffers.includes(owner)) yield* tellG(self.server, principal, S.applyG(handler, [sym('error'), e]));
        return false;
      } finally {
        if (s.agent) s.agent.abort();
        /* Answer what the agent still waits for, so its loop can end. */
        for (const j of q.items) {
          if (j.kind === 'tool') j.resolve(resultError('The session stopped.'));
          else if (j.kind === 'request' || j.kind === 'sent') j.result.reject(cancelled());
        }
        self.toolAccess.delete(thread);
        s.agent = null; s.queue = null; s.principal = null; s.steer = null;
      }
    }, { kind: 'background', name: `pi ${s.name}`, buffer: owner, by: { kind: 'agent', agent: `pi:${s.name}` }, debugOnError: false });
    const stop = () => {
      s.agent?.abort();
      thread.interrupt(cancelled());
      return Promise.allSettled([thread.done, modelDone]).then(() => {});
    };
    const jobs: EdJobs = this.server.Ed.jobs;
    job = s.job = jobs.start({
      name: `pi ${s.name}`, owner, kind: 'ai',
      placeholder: owner ? { buffer: owner, position: () => owner.rope.length } : undefined,
    }, ctx => {
      context = ctx;
      ctx.progress({ message: 'Thinking' });
      ctx.onCancel(stop);
      return thread.done.then(value => {
        if (failure) throw failure.error;
        return value;
      }, e => {
        if (e instanceof Aborted) job.cancel();
        throw e;
      });
    });
    const release = () => { if (s.job === job) s.job = null; };
    void job.promise.then(release, () => {
      if (job.state === 'cancelled' && !context) void stop();
      release();
    });
    return thread;
  }
  install() {
    const { L, S } = this, self = this;
    const D = (nm: string, args: string, doc: string, fn: PrimFn, gen?: PrimGen) => { const f = L.D(nm, args, doc, fn); f.where = 'server'; if (gen) f.gen = gen; return f; };
    const sess = (x: SchemeValue, who: string): Session => { if (x instanceof Session) return x; throw S.typeErr('pi-session', x, who); };
    const str = (x: SchemeValue, who: string): string => { if (typeof x !== 'string') throw S.typeErr('string', x, who); return x; };
    const opt = (v: SchemeValue): string | null => v === undefined || v === false ? null : v instanceof S.Sym ? v.name : typeof v === 'string' ? v : null;
    function toolAccess() {
      const thread = self.server.threads.current;
      const access = thread && self.toolAccess.get(thread);
      if (!access) throw new S.SchemeError('user-error', 'pi: no active tool scope', []);
      return access;
    }
    D('%pi-file-allowed?', 'file', 'Whether this pi tool may read FILE; record it as a result source.', ([f]) => {
      const access = toolAccess(), file = str(f, '%pi-file-allowed?');
      const canonical = self.fileGrant(access.scope, file);
      if (canonical === null) return false;
      self.recordFile(access, file, canonical);
      return true;
    });
    D('%pi-grep', 'regexp', 'Search the notes allowed to this pi tool.', () => { throw new S.SchemeError('user-error', 'pi: notes search needs a job', []); },
      function* ([re]) {
        const access = toolAccess(), notes = self.server.notes;
        if (!notes) return S.NIL;
        const job = notes.grepJob(str(re, '%pi-grep'), null);
        const granted = new Map<string, { file: string; canonical: string; verified?: boolean }>();
        job.files = job.files.filter(item => {
          const file = path.join(notes.root, item.id), canonical = self.fileGrant(access.scope, file);
          if (canonical === null) return false;
          granted.set(item.id, { file, canonical });
          if (item.file) item.file = canonical;
          return true;
        });
        const result: Awaited<ReturnType<typeof notes.grepAsync>> = yield new S.Block(notes.job(job).then(r => r.hits), 'the notes worker');
        return S.listOf(result.filter(([id]) => {
          const source = granted.get(id);
          if (!source) return false;
          if (source.verified !== undefined) return source.verified;
          source.verified = self.fileGrant(access.scope, source.file) === source.canonical;
          if (source.verified) self.recordFile(access, source.file, source.canonical);
          return source.verified;
        }));
      });
    let builtin = true;
    D('%pi-define-tool', 'name description params proc confirm', 'Define the agent tool NAME: PARAMS is ((name type "description") …), PROC takes the arguments as an alist and returns a string; CONFIRM #t asks before each call.', ([n, d, params, proc, confirm]) => {
      const name = opt(n); if (!name || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) throw new S.SchemeError('user-error', `define-pi-tool: a tool name is 1 to 64 of a-z A-Z 0-9 _ -`, []);
      const ps: [string, string, string][] = [];
      for (const p of S.arr(params)) {
        const [pn, pt, pd] = S.arr(p).map((x: SchemeValue) => opt(x) ?? (typeof x === 'string' ? x : ''));
        if (!pn || !['string', 'number', 'integer', 'boolean'].includes(pt)) throw new S.SchemeError('user-error', `define-pi-tool ${name}: a parameter is (name type "description") with type string, number, integer or boolean`, [p]);
        ps.push([pn, pt, pd || '']);
      }
      const needsReview = !builtin || !READ_TOOLS.has(name) || confirm !== false && confirm !== undefined;
      self.tools.set(name, { name, description: str(d, 'define-pi-tool'), params: ps, proc: S.proc(proc, 'define-pi-tool'), confirm: needsReview, builtin });
      return S.intern(name);
    });
    D('%pi-tools', '', 'The names of the available loopback pi tools.', () => S.listOf(self.catalogue().map(t => t.name)));
    D('%pi-session', 'name [backend tier model system]', 'The pi session NAME: the live one, else the one saved in stateDir, else a new one on BACKEND (default the current gptel-backend).', ([n, bx, t, m, sys]) => {
      const b = bx === undefined || bx === false ? self.models.currentBackend() : self.models.backendNamed(bx, 'pi');
      if (!b) throw new S.SchemeError('user-error', 'pi: no backend is configured', []);
      return self.session(str(n, 'pi'), b, opt(t) || 'default', opt(m), typeof sys === 'string' ? sys : '');
    });
    D('pi-session?', 'x', '#t if X is a pi session.', ([x]) => x instanceof Session);
    D('%pi-run', 'session prompt on-event [source]', 'Run PROMPT on a tracked background thread attributed to pi:<name>. SOURCE is an optional live ai-region snapshot. ON-EVENT receives begin, text, tool, done and error events.', ([x, p, f, source = false]) =>
      self.run(sess(x, '%pi-run'), str(p, '%pi-run'), f, self.server.Ed.E.current, source));
    D('%pi-reviewing?', 'session', 'Whether a live tool review in SESSION belongs to this frame.', ([x]) => {
      const s = sess(x, '%pi-reviewing?');
      return !!s.queue && self.server.aiBoundary.hasLegacyReview(self.server.threads.current, s.queue);
    });
    D('%pi-steer', 'session text', 'Give the running SESSION TEXT as a steering message (delivered after its current tool calls).', ([x, t]) => {
      const s = sess(x, '%pi-steer');
      if (!s.steer || !self.isOwner(s)) throw new S.SchemeError('user-error', 'pi: no running session here owned by this frame', []);
      s.steer(str(t, '%pi-steer')); return true;
    });
    D('%pi-abort', 'session', 'Deny this frame’s pending tool review or stop its run.', ([x]) => {
      const s = sess(x, '%pi-abort');
      if (s.queue && self.server.aiBoundary.denyLegacy(self.server.threads.current, s.queue)) return 'declined';
      if (!s.job || s.job.state !== 'running' || !self.isOwner(s)) return false;
      s.job.cancel(); return 'stopping';
    });
    D('%pi-running?', 'session', '#t while SESSION runs.', ([x]) => sess(x, '%pi-running?').running);
    D('%pi-set-model', 'session backend [tier model]', 'Switch SESSION to BACKEND (and TIER or MODEL) for its next run. Only loopback reuses prior conversation.', ([x, bx, t, m]) => {
      const s = sess(x, '%pi-set-model'); if (s.running) throw new S.SchemeError('user-error', `pi: session ${s.name} is running`, []);
      s.backend = self.models.backendNamed(bx, 'pi'); s.tier = opt(t) || 'default'; s.model = opt(m); return true;
    });
    D('%pi-session-info', 'session', 'An alist: name backend tier model messages running.', ([x]) => { const s = sess(x, '%pi-session-info'); return jsonToScheme(S, { name: s.name, backend: s.backend.name, tier: s.tier, model: s.model || false, messages: s.messages.length, running: s.running }); });
    D('%pi-forget', 'session', 'Drop SESSION and its saved conversation.', ([x]) => {
      const s = sess(x, '%pi-forget');
      if (s.running && !self.isOwner(s)) throw new S.SchemeError('user-error', 'pi: the running session belongs to another frame', []);
      s.job?.cancel();
      self.sessions.delete(s.name);
      try { fs.rmSync(self.file(s.name)); } catch { /* none */ }
      return true;
    });
    D('%pi-sessions', '', 'The names of the live and saved sessions.', () => {
      const names = new Set(self.sessions.keys());
      try { for (const f of fs.readdirSync(self.dir)) if (f.endsWith('.json')) names.add(f.slice(0, -5)); } catch (e) { /* none yet */ }
      return S.listOf([...names].sort());
    });
    /* The built-in tools, then those init.scm defined before these primitives existed (pi.scm kept them), which
       replace a built-in of the same name. */
    L.evalText('(set! pi--ready #t)');
    L.evalText(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scm', 'pi-tools.scm'), 'utf8'));
    builtin = false;
    L.evalText('(pi--define-pending-tools!)');
  }
  shutdown() { for (const s of this.sessions.values()) s.job?.cancel(); }
}

export const name = 'agents';
export async function install(server: Server) { const a = new Agents(server); server.agents = a; a.install(); }
export async function shutdown(server: Server) { if (server.agents) server.agents.shutdown(); }
