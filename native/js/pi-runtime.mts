// Local Markdown pi uses the editor's model owner, not the daemon or the pi SDK.
import type { AiBoundary } from '../../server/ai.mts';
import { MAX_PI_IMPORT, PI_SESSION_DIR, PI_SESSION_NAME, piTextMessages, readPiChat } from '../../server/ai-import.mts';
import type { LegacyChat } from '../../server/ai-import.mts';
import { MAX_PROMPT_BYTES, MAX_TOOL_ROUNDS, MAX_TOOL_VALUE_BYTES, RoundDelta } from '../../server/ai-models.mts';
import type { Backend, ChatMessage, RoundResult, ToolSpec, Usage } from '../../server/ai-models.mts';
import { byteLength } from '../../server/ai-owner.mts';
import type { AiModels, AiOwner, AiThread, FileIdentity } from '../../server/ai-owner.mts';
import { compileToolSchema, copyJson, toolJsonScheme } from '../../server/ai-tool-schema.mts';
import type { JsonObject } from '../../server/ai-tool-schema.mts';
import { Aborted, jsonToScheme } from '../../server/scheme-values.mts';
import type { StandaloneNotes } from './notes-runtime.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Saved = { backend?: unknown; tier?: unknown; model?: unknown; system?: unknown; messages: unknown[]; toolHistory?: boolean };
const hadToolTraffic = (raw: unknown) => {
  const m = raw as { role?: string; content?: unknown } | null;
  return m?.role === 'toolResult' || m?.role === 'assistant' && Array.isArray(m.content) && m.content.some(block => block?.type === 'toolCall');
};

export function standalonePiStorage(owner: AiOwner, state: string, denied: (file: string) => boolean) {
  const { __n: N, EdNativeHost: H } = globalThis;
  const same = (a: string, b: string) => N.windows() ? a.toLowerCase() === b.toLowerCase() : a === b;
  const lexical = H.join(state, PI_SESSION_DIR), dir = H.join(H.truename(state), PI_SESSION_DIR);
  const config = owner.files.config && H.truename(owner.files.config);
  function directory(create: boolean): boolean {
    if (denied(lexical) || denied(dir) || !same(H.truename(dir), dir)) throw new Error('Pi state directory is unavailable');
    if (create && N.pathAbsent(dir)) N.mkdirs(dir, 0o700);
    if (N.pathAbsent(dir)) return false;
    if (N.lstat(dir)?.kind !== 'dir' || !same(H.truename(dir), dir)) throw new Error('Pi state directory is not a local directory');
    return true;
  }
  function fileOf(name: string) {
    if (!PI_SESSION_NAME.test(name)) throw new Error('Invalid pi session name');
    const leaf = name + '.json';
    if (denied(H.join(lexical, leaf))) throw new Error('Pi state path is refused');
    return H.join(dir, leaf);
  }
  function stamp(file: string): string | null {
    if (denied(file) || (config && same(file, config)) || !same(H.truename(file), file)) throw new Error('Pi state path is refused');
    if (N.pathAbsent(file)) return null;
    if (N.lstat(file)?.kind !== 'file') throw new Error('Pi state is not a regular file');
    owner.files.checkNamed(file);
    if (config && N.sameFile(file, config)) throw new Error('Pi state path is refused');
    const revision = N.fileStamp(file);
    if (!revision) throw new Error('Pi state file changed');
    return revision;
  }
  function read(name: string) {
    if (!directory(false)) return null;
    const file = fileOf(name), revision = stamp(file);
    if (revision === null) return null;
    const bytes = N.readRegularFileBytes(file, MAX_PI_IMPORT, true, revision);
    if (bytes === null || !directory(false) || stamp(file) !== revision) throw new Error('Pi state file changed');
    const text = N.decodeUtf8(bytes, false);
    if (text === null || /\x00/.test(text)) throw new Error('Pi state is not UTF-8 text');
    return { text, revision };
  }
  function update(name: string, expected: string | null, saved: Saved | null): string | null {
    if (!directory(saved !== null)) return null;
    const lockPath = H.join(dir, 'standalone.lock');
    if (denied(lockPath)) throw new Error('Pi state lock is refused');
    const lease = N.tryStateLock(lockPath, true);
    if (lease === null) throw new Error('Another editor is updating saved pi state');
    try {
      const file = fileOf(name);
      if (!directory(false) || stamp(file) !== expected) throw new Error('Saved pi session changed in another editor');
      if (saved === null) {
        if (expected !== null) N.remove(file);
        return null;
      }
      const text = JSON.stringify(saved);
      if (byteLength(text) > MAX_PI_IMPORT) throw new Error('Saved pi session exceeds its size limit');
      const temp = H.join(dir, `.pi-${crypto.randomUUID()}.tmp`);
      if (denied(temp)) throw new Error('Pi temporary path is refused');
      N.writeFile(temp, text, true);
      try {
        if (!directory(false) || stamp(file) !== expected) throw new Error('Saved pi session changed in another editor');
        N.rename(temp, file);
      } finally { if (!N.pathAbsent(temp)) N.remove(temp); }
      return stamp(file);
    } finally { N.releaseStateLock(lease); }
  }
  return {
    importChat: (name: string) => readPiChat(name, key => read(key)?.text ?? null),
    load(name: string) {
      const raw = read(name);
      if (!raw) return null;
      const saved = JSON.parse(raw.text) as Saved | null;
      if (!Array.isArray(saved?.messages)) throw new Error('Saved pi session has no message list');
      return { revision: raw.revision, saved, toolHistory: saved.toolHistory === true || saved.messages.some(hadToolTraffic) };
    },
    update,
    names() {
      return directory(false) ? N.readDir(dir).flatMap(([file, isDir]) => {
        const name = file.slice(0, -5);
        if (isDir || !file.endsWith('.json') || !PI_SESSION_NAME.test(name) || denied(H.join(lexical, file))) return [];
        try { return stamp(H.join(dir, file)) ? [name] : []; } catch { return []; }
      }) : [];
    },
  };
}

type Tool = { spec: ToolSpec; valid(args: JsonObject): boolean; proc: SchemeValue; builtin: boolean; confirm: boolean };
type Grant = { input: string; identity: FileIdentity };
type TurnMessage = ChatMessage & { source?: SchemeValue; grants?: Grant[]; guarded?: string };
type NoteJob = { job: EdJob<SchemeValue>; owner: AiThread; steer: string[]; steerBytes: number };
class Session {
  running?: NoteJob;
  history: TurnMessage[];
  declare readonly name: string;
  declare backend: Backend;
  declare tier: string;
  declare model: string | null;
  declare system: string;
  declare messages: LegacyChat['messages'];
  declare revision: string | null;
  declare toolHistory: boolean;
  constructor(name: string, backend: Backend, tier: string, model: string | null,
      system: string, messages: LegacyChat['messages'], revision: string | null, toolHistory: boolean) {
    this.name = name;
    this.backend = backend;
    this.tier = tier;
    this.model = model;
    this.system = system;
    this.messages = messages;
    this.revision = revision;
    this.toolHistory = toolHistory;
    // Tool-derived state stored on disk has no live grants and cannot be replayed.
    this.history = toolHistory ? [] : messages;
  }
  __print() { return `#<pi-session ${this.name}>`; }
}
const READ_TOOLS = new Set(['list_buffers', 'read_buffer', 'grep_notes', 'apropos', 'describe', 'read_source', 'image_log', 'image_generations']);
const CODE_TOOLS = new Set(['eval_scheme', 'image_define']);
const fieldName = /^[A-Za-z0-9_-]{1,64}$/;
const quote = (data: unknown) => JSON.stringify(data, null, 2).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, c =>
  c === '\n' ? c : c.split('').map(x => `\\u${x.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));

export function installStandalonePi(owner: AiOwner, models: AiModels, boundary: AiBoundary,
    storage: ReturnType<typeof standalonePiStorage>, notes: StandaloneNotes) {
  const { Ed, L, threads, files } = owner, { S } = L, { __n: N } = globalThis;
  const sessions = new Map<string, Session>(), tools = new Map<string, Tool>();
  const access = new WeakMap<AiThread, { scope: SchemeValue; grants: Map<string, Grant> }>();
  const error = (text: string) => new S.SchemeError('user-error', text, []);
  const sym = (name: string) => S.intern(name);
  const opt = (x: SchemeValue) => x instanceof S.Sym ? x.name : typeof x === 'string' ? x : null;
  const D = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue) => {
    const proc = L.D(name, args, doc, fn); proc.where = 'server'; return proc;
  };
  function session(x: SchemeValue) {
    if (!(x instanceof Session) || sessions.get(x.name) !== x) throw error('Pi session is unavailable');
    return x;
  }
  function toolAccess() {
    const current = threads.current, scope = current && access.get(current);
    if (!scope) throw error('Pi: no active tool scope');
    return scope;
  }
  function grant(scope: SchemeValue, input: string): Grant {
    const file = boundary.checkLocalToolFile(scope, input), identity = files.identity(file, false);
    if (!identity || identity.file !== file) throw error('Pi tool file changed');
    return { input, identity };
  }
  function recheck(scope: SchemeValue, g: Grant) {
    const now = grant(scope, g.input).identity;
    if (now.key !== g.identity.key || now.file !== g.identity.file) throw error('Pi tool file changed');
  }
  const catalogue = () => [...tools.values()].filter(t => !CODE_TOOLS.has(t.spec.name) || L.get('ai-allow-model-scheme') === true);
  const owns = (run: NoteJob) => threads.current?.frame === run.owner.frame && !run.owner.frame?.closed;

  function run(s: Session, prompt: string, handler: SchemeValue, source: SchemeValue) {
    const parent = threads.current, frame = parent?.frame;
    if (!parent || !frame || frame.closed) throw error('Pi needs the live editing frame');
    if (s.running) throw error('Pi session is running (pi-steer adds to it, pi-abort stops it)');
    const buffer = Ed.E.current, callback = S.proc(handler, 'pi'), b = s.backend, endpoint = b.endpoint;
    const remote = !owner.isLoopback(endpoint), { model, tier } = models.resolve(b, s.tier, s.model);
    const offered = remote ? [] : catalogue(), byName = new Map(offered.map(t => [t.spec.name, t]));
    const specs = offered.map(t => t.spec), run: NoteJob = { job: undefined!, owner: parent, steer: [], steerBytes: 0 };
    const event = function* (name: string, data: SchemeValue = S.NIL) { yield* S.applyG(callback, [sym(name), data]); };
    const job = Ed.jobs.start({ name: `pi ${s.name}`, kind: 'ai', owner: buffer,
      placeholder: { buffer, position: () => buffer.rope.length } }, async (ctx: EdJobContext) => {
      const thread = threads.spawn(function* (task) {
        const check = () => {
          ctx.throwIfCancelled();
          if (frame.closed || !Ed.E.buffers.includes(buffer)) throw error('The initiating Pi frame or note closed');
          if (b.endpoint !== endpoint) throw error('The Pi model recipient changed');
          if (specs.some(t => CODE_TOOLS.has(t.name)) && L.get('ai-allow-model-scheme') !== true) throw error('Pi Scheme tools were disabled');
        };
        const review = { check, key: run, progress: (message: string) => ctx.progress({ message }) };
        const history = sym('ai-history-source');
        const sentHistory: TurnMessage[] = remote ? [] : s.history.slice();
        const newText: LegacyChat['messages'] = [{ role: 'user', content: prompt }];
        let next: TurnMessage[] = [{ role: 'user', content: prompt, source }];
        let began = false, usedTools = false, complete = false;
        const usage: Usage = { input: 0, output: 0 };
        try {
          for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
            check();
            sentHistory.push(...next);
            next = [];
            const transcript = remote ? sentHistory.splice(0) : sentHistory;
            const input = transcript.map(m => ({ role: m.role, content: m.guarded ?? m.content, source: m.source ?? history }));
            const prepared = yield* boundary.prepareLegacy(parent, b, input, { ...review, toolCount: specs.length, historical: i !== 0 });
            if (prepared.messages.length !== input.length || prepared.messages.some((m, j) =>
              m.role !== input[j].role || m.content !== input[j].content || m.toolHistory || m.images?.length))
              throw error('Pi request hook changed the exact model context');
            const recheckSend = () => {
              prepared.recheck();
              for (const m of transcript) for (const g of m.grants ?? []) recheck(prepared.scope, g);
            };
            const messages = transcript.map(({ role, content, toolHistory }) => ({ role, content, toolHistory }));
            const producer = models.singleRoundG(b, { model, tier, system: remote ? undefined : s.system,
              messages, tools: specs, caller: 'pi' }, recheckSend, function* () {
              yield* boundary.finishLegacy(prepared, 'sent', check);
              if (!began) { began = true; yield* event('begin'); }
            });
            let text = '', result: RoundResult;
            try {
              let value: SchemeValue;
              for (;;) {
                const step = producer.next(value);
                if (step.done) { result = step.value; break; }
                if (step.value instanceof RoundDelta) {
                  check();
                  const delta = step.value.text;
                  text += delta; ctx.write(delta); ctx.progress({ message: 'Writing' });
                  yield* event('text', jsonToScheme(S, { delta }));
                  value = undefined;
                } else value = yield step.value;
              }
            } finally { producer.return(undefined!); }
            if (result.usage) { usage.input += result.usage.input; usage.output += result.usage.output; }
            if (text) newText.push({ role: 'assistant', content: text });
            if (result.reason === 'tools' && !remote && result.toolBlocks && result.calls.length) {
              usedTools = true;
              const toolHistory: NonNullable<ChatMessage['toolHistory']> = { text, blocks: result.toolBlocks, results: [], bytes: 0 };
              const grants: Grant[] = [];
              for (const call of result.calls) {
                check();
                const { name, input: args, callId: id } = call;
                yield* event('tool-start', jsonToScheme(S, { name }));
                ctx.progress({ message: `Running ${name}` });
                const tool = byName.get(name);
                const captured = new Map<string, Grant>();
                let answer = { text: 'Tool arguments do not match an offered Pi tool.', error: true };
                try {
                  access.set(task, { scope: prepared.scope, grants: captured });
                  if (tool?.valid(args)) {
                    if (CODE_TOOLS.has(name)) {
                      answer = yield* boundary.dispatchLegacyCode(parent, prepared.scope, name, args.code as string, tool.proc, { ...review, id });
                    } else {
                      const target = () => Ed.E.buffers.find(candidate => candidate.name === args.name);
                      const scoped = tool.builtin && (name === 'edit_buffer' || name === 'read_buffer');
                      const buf = scoped ? target() : undefined;
                      if (scoped && !buf) throw error('The requested buffer is not open');
                      const file = buf?.file || null, ver = buf?.ver;
                      const g = file ? grant(prepared.scope, file) : null;
                      const preview = `Tool: ${name}\nDescription: ${quote(tool.spec.description)}\n` +
                        (g ? `File: ${quote(g.identity.file)}\n` : '') + `\nFinal arguments:\n${quote(args)}\n`;
                      const approved = !tool.confirm || (yield* boundary.reviewLegacy(parent, 'ai-tool', preview, review));
                      check();
                      if (!approved) answer = { text: 'The tool call was declined or could not be fully reviewed.', error: true };
                      else {
                        if (buf && (target() !== buf || (buf.file || null) !== file || buf.ver !== ver)) throw error('The reviewed Pi tool target changed');
                        if (g) { recheck(prepared.scope, g); captured.set(g.input, g); }
                        const value = yield* S.applyG(tool.proc, [toolJsonScheme(S, args, true)]);
                        answer = { text: typeof value === 'string' ? value : S.write(value), error: false };
                      }
                    }
                  }
                } catch (e) {
                  if (ctx.cancelled || e instanceof Aborted || e instanceof S.Unwind || e instanceof S.Interrupt) throw e;
                  answer = { text: `Error: ${Ed.errorText(e)}`, error: true };
                } finally { access.delete(task); }
                if (byteLength(answer.text) > MAX_TOOL_VALUE_BYTES) answer = { text: 'Pi tool result exceeds its size limit.', error: true };
                yield* event('tool-end', jsonToScheme(S, { name, result: answer.text, error: answer.error }));
                toolHistory.results.push({ id, name, text: answer.text, isError: answer.error, source: false });
                grants.push(...captured.values());
              }
              const guarded = JSON.stringify(toolHistory);
              toolHistory.bytes = byteLength(guarded);
              if (toolHistory.bytes > MAX_PROMPT_BYTES) throw error('Pi tool round exceeds its size limit');
              sentHistory.push({ role: 'assistant', content: text, toolHistory, guarded, grants });
            } else if (text && !remote) sentHistory.push({ role: 'assistant', content: text });
            for (const steer of run.steer.splice(0)) {
              const m = { role: 'user' as const, content: steer };
              newText.push(m); next.push(remote ? { ...m, source: false } : m);
            }
            run.steerBytes = 0;
            if (result.reason !== 'tools' && !next.length) { complete = true; break; }
            if (remote && !next.length) throw error('A remote Pi recipient cannot request tools');
          }
          if (!complete) throw error('Pi reached its model round limit');
          check();
          const messages = [...s.messages, ...newText], toolHistory = s.toolHistory || usedTools;
          s.revision = storage.update(s.name, s.revision, { backend: b.name, tier: s.tier, model: s.model,
            system: s.system, messages, toolHistory });
          s.messages = messages; s.toolHistory = toolHistory;
          if (remote) s.history.push(...newText);
          else s.history = sentHistory.map(({ source: _source, ...m }) => m);
          yield* event('done', jsonToScheme(S, { model, tier, 'input-tokens': usage.input, 'output-tokens': usage.output }));
          return true;
        } catch (e) {
          if (Ed.E.buffers.includes(buffer) && (began || !(e instanceof Aborted))) {
            const condition = e instanceof S.SchemeError ? e : error(ctx.cancelled ? 'Pi turn cancelled' : Ed.errorText(e));
            yield* event('error', condition);
          }
          throw e;
        }
      }, { name: `pi ${s.name}`, buffer, by: { kind: 'agent', agent: `pi:${s.name}` }, debugOnError: false });
      ctx.onCancel(() => { thread.kill(); return thread.done.then(() => {}, () => {}); });
      const retire = frame.onClose(() => run.job.cancel());
      try { return await thread.done; } finally { retire(); }
    });
    run.job = job;
    s.running = run;
    const retire = () => { if (s.running === run) s.running = undefined; };
    void job.promise.then(retire, retire);
    return job;
  }

  D('%pi-file-allowed?', 'file', 'Check and record a Pi tool result source.', ([value]) => {
    const active = toolAccess();
    try { const file = grant(active.scope, S.str(value)); active.grants.set(file.input, file); return true; }
    catch { return false; }
  });
  D('%pi-grep', 'regexp', 'Search only notes allowed to the active Pi tool.', ([value]) => {
    const active = toolAccess(), checked = new Map<string, Grant>();
    const hits = notes.grep(S.str(value), null, file => {
      try { checked.set(file, grant(active.scope, file)); return true; } catch { return false; }
    });
    return S.listOf(hits.filter(([id]) => {
      const location = notes.location(id), g = location && checked.get(location[0]);
      if (!g) return false;
      try { recheck(active.scope, g); active.grants.set(g.input, g); return true; } catch { return false; }
    }));
  });
  let builtin = true;
  D('%pi-define-tool', 'name description params proc confirm', 'Register a local Pi Scheme tool.', ([n, description, parameters, proc, confirm]) => {
    const name = opt(n);
    if (!name || !fieldName.test(name)) throw error('Invalid Pi tool name');
    if (!tools.has(name) && tools.size === 64) throw error('Too many Pi tools');
    const properties: Record<string, unknown> = Object.create(null);
    for (const parameter of S.arr(parameters)) {
      const [key, type, doc] = S.arr(parameter).map(opt);
      if (!key || !fieldName.test(key) || Object.hasOwn(properties, key) || !type || !['string', 'number', 'integer', 'boolean'].includes(type))
        throw error('Invalid Pi tool parameter');
      properties[key] = { type, description: doc ?? '' };
    }
    const { schema, valid } = compileToolSchema(copyJson({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false }));
    tools.set(name, { spec: { name, description: S.str(description), inputSchema: schema }, valid, proc: S.proc(proc, 'define-pi-tool'), builtin,
      confirm: !builtin || !READ_TOOLS.has(name) || confirm === true });
    return sym(name);
  });
  D('%pi-tools', '', 'List local loopback Pi tools.', () => S.listOf(catalogue().map(t => t.spec.name)));
  D('%pi-session', 'name [backend tier model system]', 'Look up a live or saved Markdown Pi session.', ([raw, backend, tier, model, system]) => {
    const name = S.str(raw);
    if (!PI_SESSION_NAME.test(name)) throw error('Invalid Pi session name');
    const live = sessions.get(name);
    if (live) return live;
    const stored = storage.load(name), saved = stored?.saved;
    const chosen = () => models.backendNamed(backend === false || backend === undefined ? L.call('%current-backend', []) : backend, 'pi');
    let b: Backend;
    if (typeof saved?.backend === 'string') {
      try { b = models.backendNamed(saved.backend, 'pi'); } catch { b = chosen(); }
    } else b = chosen();
    const s = new Session(name, b, opt(saved?.tier) || opt(tier) || 'default', opt(saved ? saved.model : model),
      opt(saved?.system) ?? opt(system) ?? '', piTextMessages(saved?.messages ?? []), stored?.revision ?? null, stored?.toolHistory ?? false);
    sessions.set(name, s);
    return s;
  });
  D('pi-session?', 'x', '#t if X is a Pi session.', ([x]) => x instanceof Session);
  D('%pi-run', 'session prompt on-event [source]', 'Start a Markdown Pi job in this frame.', ([s, prompt, event, source = false]) =>
    run(session(s), S.str(prompt), event, source));
  D('%pi-reviewing?', 'session', 'Whether the session has a review in this frame.', ([x]) => {
    const run = session(x).running;
    return !!run && boundary.hasLegacyReview(threads.current, run);
  });
  D('%pi-steer', 'session text', 'Queue this frame’s steering for the next model round.', ([x, value]) => {
    const run = session(x).running, text = S.str(value);
    if (!run || !owns(run)) throw error('Pi: no running session owned by this frame');
    const bytes = byteLength(text);
    if (!text.trim() || run.steer.length >= 32 || run.steerBytes + bytes > 64 * 1024) throw error('Invalid or over-limit Pi steering');
    run.steer.push(text); run.steerBytes += bytes;
    return true;
  });
  D('%pi-abort', 'session', 'Decline this frame’s review, or stop its Pi turn.', ([x]) => {
    const run = session(x).running;
    if (!run || !owns(run)) return false;
    if (boundary.denyLegacy(threads.current, run)) return 'declined';
    run.job.cancel(); return 'stopping';
  });
  D('%pi-running?', 'session', '#t while the Pi session runs.', ([x]) => !!session(x).running);
  D('%pi-set-model', 'session backend [tier model]', 'Select a backend and model for this note’s next turn.', ([x, backend, tier, model]) => {
    const s = session(x);
    if (s.running) throw error('The Pi session is running');
    const b = models.backendNamed(backend, 'pi'), t = opt(tier) || 'default', m = opt(model);
    models.resolve(b, t, m);
    s.backend = b; s.tier = t; s.model = m;
    return true;
  });
  D('%pi-session-info', 'session', 'Describe a Markdown Pi session.', ([x]) => {
    const s = session(x);
    return jsonToScheme(S, { name: s.name, backend: s.backend.name, tier: s.tier, model: s.model ?? false, messages: s.messages.length, running: !!s.running });
  });
  D('%pi-forget', 'session', 'Forget the saved Pi session without changing its note.', ([x]) => {
    const s = session(x), run = s.running;
    if (run && !owns(run)) throw error('The Pi session belongs to another frame');
    storage.update(s.name, s.revision, null);
    run?.job.cancel(); sessions.delete(s.name);
    return true;
  });
  D('%pi-sessions', '', 'List live and saved Pi session names.', () => S.listOf([...new Set([...sessions.keys(), ...storage.names()])].sort()));
  D('%edwin-find-source', 'name', 'Find the runtime definition of NAME.', ([name]) => L.call('find-definition-location', [name]));
  D('%edwin-source', 'file line [count]', 'Read lines of embedded Edwin source.', ([value, from, count = 40]) => {
    const file = S.str(value).replace(/^edwin[:/]/, '');
    const match = /^(scm|src|server)\/([a-z0-9-]+)\.(scm|ts|mts)$/.exec(file);
    const text = match && (match[1] === 'scm' && match[3] === 'scm' ? N.shippedConfig(`${match[2]}.scm`)
      : match[1] === 'src' && match[3] === 'ts' ? N.shippedSource(match[2])
      : match[1] === 'server' && match[3] === 'mts' ? N.shippedSource(file) : null);
    if (text === null) throw error('Not an embedded Edwin source file');
    const start = Math.max(0, S.int(from) - 1), length = Math.max(0, Math.min(400, S.int(count)));
    return text.split('\n').slice(start, start + length).join('\n');
  });
  L.evalText("(require 'pi) (set! pi--ready #t)");
  L.evalText(N.shippedConfig('pi-tools.scm')!, 'edwin:scm/pi-tools.scm');
  builtin = false;
  L.evalText('(pi--define-pending-tools!)');
}
