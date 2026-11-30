/// <reference path="../src/ai-backends.d.ts" />
// The editor owner runs ACP turns and reviews. Only the consenting native frame owns the child.
import { ACP_PROTOCOL_VERSION, AcpPeer, acpPermissionPreview } from './ai-acp-protocol.mts';
import type { AcpPermissionRequest } from './ai-acp-protocol.mts';
import type { SchemeValue } from './main.mts';
import { byteLength } from './ai-owner.mts';
import type { AiFrame, AiOwner } from './ai-owner.mts';
import { Aborted } from './scheme-values.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Define = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue, gen?: (argv: SchemeValue[]) => SchemeGen) => void;
type Delivery = { write(text: string): void; close(): void };
type Envelope = { requestId: number; messageCount: number; toolCount: number; sourceIds: string[] };
export type PipeExit = { code: number | null; signal: string | null; reason: string | null };
export interface Pipe {
  readonly review: EdAiLaunch & { id: string };
  readonly exit: Promise<PipeExit>;
  start(): Promise<void>;
  write(text: string): void;
  closeStdin(): void;
  close(): void;
  next(): Promise<string | null>;
}
export interface ExternalTransport {
  available(frame: AiFrame): boolean;
  unavailable: string;
  recipient(input: string): string | null;
  prepare(frame: AiFrame, launch: EdAiLaunch, stdin?: string): Pipe;
}
export type ExternalReview = { kind: 'ai-tool' | 'ai-disclosure'; preview: string }
  | { kind: 'ai-launch'; preview: string; launch: Pipe['review']; open(): Promise<void> };
export interface ExternalJob {
  frame: AiFrame | null;
  job: EdJob<SchemeValue>;
  session: SchemeValue;
  check(): void;
  output(delta: string, id: number, scope: SchemeValue): Gen<void>;
  review(review: ExternalReview): Gen<boolean>;
}
interface ExternalApi {
  D: Define;
  job(cancel: SchemeValue): ExternalJob;
  start(name: string, run: (cancel: object) => SchemeGen, session: SchemeValue): EdJob<SchemeValue>;
  destination(value: SchemeValue, session: SchemeValue): () => Delivery | null;
  chatDestination(session: SchemeValue): SchemeValue;
  message(text: string, typed?: boolean): SchemeValue;
  requestId(): number;
  sessions: {
    assertOpen(s: SchemeValue): void;
    isClosed(s: SchemeValue): boolean;
    cursor(s: SchemeValue): number;
    append(s: SchemeValue, kind: string, data: SchemeValue): Gen<SchemeValue>;
    typedExport(s: SchemeValue): { text: string; ids: string[] };
    onChange(listener: (s: SchemeValue) => void): void;
  };
  context: {
    externalScope(recipient: string, session: SchemeValue): SchemeValue;
    prepareExternal(message: SchemeValue, scope: SchemeValue, check: () => void): Gen<string>;
    transportBefore(scope: SchemeValue, direction: 'send' | 'receive', envelope: Envelope, check: () => void): Gen<void>;
    transportAfter(scope: SchemeValue, direction: 'send' | 'receive', envelope: Envelope, reason: string, check: () => void): Gen<void>;
  };
}
type Config = { argv: string[]; cwd: string; recipient: string; resolver: SchemeValue };
type Remote = { config: Config; owner: AiFrame; unwatch?: () => void; peer?: AcpPeer; id?: string; canLoad: boolean; job?: EdJob<SchemeValue> };
type Lane = { selected: Config | null; cut: number; generation: number; remote?: Remote };
const TURN_MS = 180_000, LAUNCH_MS = 15_000, CANCEL_GRACE_MS = 200;
const PROMPT_BYTES = 64 * 1024, PROGRAM_INPUT = 2048;
const unsafe = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

export function installAiExternal(server: AiOwner, api: ExternalApi, pipes: ExternalTransport) {
  const { L } = server, { S } = L;
  const { D, sessions, context } = api;
  const configs = new WeakMap<object, Config>();
  const lanes = new WeakMap<object, Lane>();
  const live = new Map<AiFrame, Set<Remote>>();
  const localJobs = new WeakMap<object, Set<EdJob<SchemeValue>>>();
  const error = (text: string) => new S.SchemeError('user-error', text, []);
  const sym = (name: string) => S.intern(name);
  const alist = (fields: [string, SchemeValue][]) => S.listOf(fields.map(([k, v]) => S.cons(sym(k), v)));
  const docValue = '#<ai-agent-client>';
  const blocked = (name: string, args: string, doc: string, gen: (argv: SchemeValue[]) => SchemeGen) =>
    D(name, args, doc, () => { throw error(`${name}: cannot wait here`); }, gen);
  const readString = (value: SchemeValue, label: string) => {
    if (typeof value !== 'string' || !value || unsafe.test(value) || byteLength(value) > 2048)
      throw error(`Invalid ${label}`);
    return value;
  };
  function readArgv(value: SchemeValue) {
    const argv: string[] = [];
    for (; value instanceof S.Pair; value = value.cdr) {
      if (argv.length === 32) throw error('AI executable argument count exceeded');
      argv.push(value.car === '' && argv.length ? '' : readString(value.car, 'AI executable argument'));
    }
    if (value !== S.NIL || !argv[0]?.startsWith('/') || byteLength(JSON.stringify(argv)) > 4096)
      throw error('Use a bounded argv list with an absolute executable');
    return argv;
  }
  function absolute(value: SchemeValue) {
    const dir = readString(value, 'AI executable working directory');
    if (!dir.startsWith('/')) throw error('Use an absolute local working directory');
    return dir;
  }
  function nameRecipient(value: SchemeValue) {
    const input = readString(value, 'external agent recipient');
    if (input === 'local-only') return input;
    const recipient = pipes.recipient(input);
    if (!recipient) throw error('Use an HTTPS recipient URL without credentials, query, or fragment');
    return recipient;
  }
  function lane(session: SchemeValue) {
    let s = lanes.get(session);
    if (!s) { s = { selected: null, cut: 0, generation: 0 }; lanes.set(session, s); }
    return s;
  }
  function detach(remote: Remote) {
    remote.unwatch?.();
    remote.job?.cancel();
    if (!remote.job) remote.peer?.close();
    const owned = live.get(remote.owner);
    owned?.delete(remote);
    if (!owned?.size) live.delete(remote.owner);
  }
  function switchTo(session: SchemeValue, driver: SchemeValue) {
    sessions.assertOpen(session);
    const next = driver === false ? null : configs.get(driver);
    if (next === undefined) throw error('Configure an `ai-agent-client` driver in the editor owner’s init.scm (see docs/ai-external.md)');
    const s = lane(session);
    if (s.selected !== next || s.remote) {
      for (const job of localJobs.get(session) ?? []) job.cancel();
      if (s.remote) detach(s.remote);
      s.remote = undefined;
      s.selected = next;
      s.cut = sessions.cursor(session);
      s.generation++;
    }
  }
  sessions.onChange(session => {
    const s = lanes.get(session);
    if (s && sessions.isClosed(session)) {
      if (s.remote) detach(s.remote);
      lanes.delete(session);
    }
  });
  // Individual logical frames retire their own children on close.

  function* wait<T>(promise: Promise<T>, deadline: number, why: string): Gen<T> {
    const timesOut = Promise.withResolvers<never>();
    const timer = setTimeout(() => timesOut.reject(error('External AI operation timed out')), Math.max(0, deadline - Date.now()));
    try { return (yield new S.Block(Promise.race([promise, timesOut.promise]), why)) as T; }
    finally { clearTimeout(timer); }
  }
  function requireProcessFrame(frame: AiFrame | null | undefined): AiFrame {
    if (!frame || frame.closed || !pipes.available(frame)) throw error(pipes.unavailable);
    return frame;
  }
  function assertOwner(job: ExternalJob): AiFrame {
    job.check();
    return requireProcessFrame(job.frame);
  }
  function* launch(job: ExternalJob, pipe: Pipe, preview = ''): Gen<void> {
    assertOwner(job);
    const approved = yield* job.review({ kind: 'ai-launch', preview, launch: pipe.review, open: () => pipe.start() });
    server.log.info('ai', { event: 'external launch', decision: approved ? 'allowed' : 'denied' });
    if (!approved) throw error('External process launch was not approved');
    assertOwner(job);
  }
  function* permission(job: ExternalJob, session: SchemeValue, config: Config, scope: SchemeValue, request: AcpPermissionRequest): Gen<string | null> {
    const option = request.options.find(o => o.kind === 'allow_once');
    let approved = false;
    if (option) {
      assertOwner(job);
      // The resolver gets inert data. Peer tools never become Edwin tool handles.
      const description = alist([['kind', sym('external-permission')], ['title', request.toolCall.title ?? 'External tool']]);
      const args = JSON.stringify(request.toolCall);
      const verdict = yield* S.applyG(config.resolver, [description, args, scope]);
      assertOwner(job);
      if (verdict instanceof S.Pair && (verdict.car === sym('ask') && verdict.cdr instanceof S.Pair
          && typeof verdict.cdr.car === 'string' && verdict.cdr.cdr === S.NIL
          || verdict.car === sym('allow') && verdict.cdr === S.NIL)) {
        approved = yield* job.review({ kind: 'ai-tool', preview:
          `External agent permission (once)\nRecipient: ${JSON.stringify(config.recipient)}\nDirectory: ${JSON.stringify(config.cwd)}\n`
          + `\n${acpPermissionPreview(request, option.optionId)}` });
      }
    }
    assertOwner(job);
    yield* sessions.append(session, 'external-permission', alist([['outcome', sym(approved ? 'allowed-once' : 'denied')]]));
    assertOwner(job);
    return approved ? option!.optionId : null;
  }
  function stopPeer(remote: Remote, peer: AcpPeer, cancel: boolean) {
    if (remote.peer === peer) remote.peer = undefined;
    if (!cancel || !remote.id) { peer.close(); return; }
    try { peer.cancel(remote.id); } catch { peer.close(); return; }
    setTimeout(() => peer.close(), CANCEL_GRACE_MS).unref?.();
  }
  function* run(config: Config, session: SchemeValue, input: SchemeValue, destination: SchemeValue, cancel: SchemeValue,
      exported?: { text: string; ids: string[] }, checkMode?: () => void): Gen<SchemeValue> {
    const job = api.job(cancel);
    if (session !== job.session) throw error('Run the external turn inside ai-start on its own session');
    const owner = assertOwner(job);
    const s = lane(session);
    const generation = s.generation, begin = api.destination(destination, session);
    const check = () => {
      assertOwner(job); sessions.assertOpen(session); checkMode?.();
      if (s.generation !== generation) throw error('The AI chat driver changed before this turn finished');
    };
    const scope = context.externalScope(config.recipient, session), id = api.requestId();
    const envelope = { requestId: id, messageCount: 1, toolCount: 0, sourceIds: [] };
    check();
    const text = yield* context.prepareExternal(input, scope, check);
    if (byteLength(text) > PROMPT_BYTES) throw error('External AI prompt exceeds its byte limit');
    const existing = s.remote;
    if (existing && existing.config === config && existing.owner !== owner && !existing.owner.closed)
      throw error('This external session belongs to a different live desktop frame');
    if (existing?.job) throw error('The previous external turn is still ending');
    yield* context.transportBefore(scope, 'send', envelope, check);
    if (exported) {
      const approved = yield* job.review({ kind: 'ai-disclosure', preview:
        `Recipient: ${JSON.stringify(config.recipient)}\n\nExport exact earlier typed messages:\n`
        + JSON.stringify(text).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`) });
      check();
      yield* sessions.append(session, 'external-disclosure', alist([
        ['outcome', sym(approved ? 'allowed' : 'denied')], ['entries', S.listOf(exported.ids)],
      ]));
      if (!approved) throw error('External history export was not approved');
    }
    check();
    let remote = s.remote;
    if (!remote || remote.config !== config || remote.owner !== owner) {
      if (remote) detach(remote);
      let owned = live.get(owner);
      if (!owned) live.set(owner, owned = new Set());
      if (owned.size >= 4) throw error('Too many external sessions on this frame; close one before starting another');
      s.remote = remote = { config, owner, canLoad: false };
      owned.add(remote);
      const connection = remote;
      remote.unwatch = owner.onClose(() => detach(connection));
    }
    remote.job = job.job;
    let pipe: Pipe | undefined, peer = remote.peer, delivery: Delivery | null = null;
    let sent = false, success = false, activePrompt = false;
    try {
      if (!peer) {
        pipe = pipes.prepare(owner, { argv: config.argv, cwd: config.cwd, recipient: config.recipient, mode: 'acp' });
        yield* launch(job, pipe);
        check();
        peer = new AcpPeer(pipe);
        remote.peer = peer;
        const locked = peer, instance = remote;
        void pipe.exit.then(status => {
          if (instance.peer !== locked) return;
          instance.peer = undefined;
          // A clean child can send its final reply and exit in the same native poll.
          if (!instance.job || status.reason || status.code !== 0) locked.close();
        });
        const init = yield* wait(peer.call('initialize', { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} }).next(),
          Date.now() + LAUNCH_MS, 'ACP initialization');
        if (!init.done) throw error('ACP agent sent an update before initialization');
        const params = { cwd: config.cwd, mcpServers: [] as [] };
        if (remote.id && remote.canLoad && init.value.agentCapabilities?.loadSession === true) {
          const loading = peer.call('session/load', { ...params, sessionId: remote.id });
          const started = Date.now() + LAUNCH_MS;
          for (;;) {
            const event = yield* wait(loading.next(), started, 'ACP session resume');
            if (event.done) break;
            if (event.value.type !== 'text') throw error('ACP session resume cannot request permission');
          }
        } else {
          remote.id = undefined;
          const created = yield* wait(peer.call('session/new', params).next(), Date.now() + LAUNCH_MS, 'ACP session creation');
          if (!created.done) throw error('ACP agent sent an update before session creation');
          remote.id = created.value.sessionId;
        }
        remote.canLoad = init.value.agentCapabilities?.loadSession === true;
      }
      check();
      if (!remote.id) throw error('ACP agent did not open a session');
      if (!exported) yield* sessions.append(session, 'message', input);
      check();
      delivery = begin();
      const stream = peer.call('session/prompt', { sessionId: remote.id, prompt: [{ type: 'text', text }] });
      const deadline = Date.now() + TURN_MS, fragments: string[] = [];
      let step = stream.next();
      void step.catch(() => {}); // A transport hook can throw before this pending read is awaited.
      sent = activePrompt = true;
      yield* context.transportAfter(scope, 'send', envelope, 'sent', check);
      yield* context.transportBefore(scope, 'receive', envelope, check);
      let reason: string;
      for (;;) {
        const event = yield* wait(step, deadline, 'ACP turn update');
        check();
        if (event.done) { reason = event.value.stopReason; activePrompt = false; break; }
        if (event.value.type === 'text') {
          const delta = event.value.text;
          yield* job.output(delta, id, scope);
          check(); fragments.push(delta); delivery?.write(delta);
        } else {
          const option = yield* permission(job, session, config, scope, event.value);
          check(); peer.answerPermission(event.value, option);
        }
        step = stream.next();
      }
      // Failed, cancelled and truncated turns are not fed back as complete replies.
      const stop = reason === 'end_turn' ? 'done' : reason === 'cancelled' ? 'cancelled' : 'length';
      const reply = alist([['text', fragments.join('')], ['reason', sym(stop)], ['calls', S.NIL], ['usage', false], ['condition', false]]);
      yield* context.transportAfter(scope, 'receive', envelope, stop, check);
      delivery?.close(); delivery = null;
      yield* sessions.append(session, 'reply', reply);
      success = true;
      return reply;
    } catch (e) {
      if (e instanceof Aborted || e instanceof S.Interrupt || e instanceof S.Unwind) throw e;
      try { yield* context.transportAfter(scope, sent ? 'receive' : 'send', envelope, 'error', check); }
      catch { /* preserve the original failure */ }
      if (e instanceof S.SchemeError) throw e;
      throw error('External agent connection or protocol failed');
    } finally {
      delivery?.close();
      if (!success && peer) stopPeer(remote, peer, activePrompt);
      else if (!success) pipe?.close();
      remote.job = undefined;
    }
  }

  D('ai-agent-client', 'argv rules resolver', 'Return a callable ACP driver. RULES explicitly name directory and recipient; launch and permissions require live approval.', ([argv, rules, resolver]) => {
    let dir: SchemeValue, recipient: SchemeValue;
    for (let count = 0; rules instanceof S.Pair; rules = rules.cdr) {
      const entry = rules.car;
      if (++count > 2 || !(entry instanceof S.Pair)) throw error('Use AI agent rules directory and recipient');
      if (entry.car === sym('directory') && dir === undefined) dir = entry.cdr;
      else if (entry.car === sym('recipient') && recipient === undefined) recipient = entry.cdr;
      else throw error('Use AI agent rules directory and recipient');
    }
    if (rules !== S.NIL) throw error('Use an AI agent rules alist');
    const config = { argv: readArgv(argv), cwd: absolute(dir), recipient: nameRecipient(recipient), resolver: S.proc(resolver, 'ai-agent-client') };
    const driver = Object.assign(() => { throw error('Call the ACP driver inside ai-start'); }, {
      __print: () => docValue,
      gen: function* ([session, message, dest, cancel]: SchemeValue[]) {
        return yield* run(config, session, message, dest, cancel);
      },
    });
    configs.set(driver, config);
    return driver;
  });
  blocked('ai-program', 'argv input cancel [directory]', 'Run literal argv on a consenting desktop, with bounded stdin/stdout. Invokes no shell.',
    function* ([argv, value, cancel, dir = '/']) {
      const job = api.job(cancel), owner = assertOwner(job);
      const input = S.str(value, 'ai-program');
      if (byteLength(input) > PROGRAM_INPUT || /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x7f-\x9f]/u.test(input))
        throw error('AI program stdin exceeds the review limit or contains invisible controls');
      const command = readArgv(argv), scope = context.externalScope('local-program', job.session);
      const envelope = { requestId: api.requestId(), messageCount: input ? 1 : 0, toolCount: 0, sourceIds: [] };
      const check = () => { assertOwner(job); };
      yield* context.transportBefore(scope, 'send', envelope, check);
      const pipe = pipes.prepare(owner, { argv: command, cwd: absolute(dir), recipient: 'local-program', mode: 'program' }, input);
      try {
        yield* launch(job, pipe, `Stdin (literal): ${JSON.stringify(input)}`);
        if (input) pipe.write(input);
        pipe.closeStdin();
        yield* context.transportAfter(scope, 'send', envelope, 'sent', check);
        yield* context.transportBefore(scope, 'receive', envelope, check);
        const deadline = Date.now() + 30_000, out: string[] = [];
        for (;;) {
          const chunk = yield* wait(pipe.next(), deadline, 'AI program stdout');
          check();
          if (chunk === null) break;
          out.push(chunk);
        }
        const exit = yield* wait(pipe.exit, deadline, 'AI program exit');
        const ok = exit.code === 0 && !exit.reason;
        yield* context.transportAfter(scope, 'receive', envelope, ok ? 'done' : 'error', check);
        if (!ok) throw error(`AI program failed${exit.code === null ? '' : ` (exit ${exit.code})`}`);
        return out.join('');
      } finally { pipe.close(); }
    });
  return {
    switchTo,
    cut(session: SchemeValue) { return lanes.get(session)?.cut ?? 0; },
    bindLocal(session: SchemeValue, job: EdJob<SchemeValue>) {
      let jobs = localJobs.get(session);
      if (!jobs) localJobs.set(session, jobs = new Set());
      jobs.add(job);
      const retire = () => {
        jobs.delete(job);
        if (!jobs.size) localJobs.delete(session);
      };
      void job.promise.then(retire, retire);
    },
    checkSubmit(session: SchemeValue) {
      if (lanes.get(session)?.selected) requireProcessFrame(server.threads.current?.frame);
    },
    submit(session: SchemeValue, text: string | false, typed = false) {
      const s = lanes.get(session), config = s?.selected;
      if (!config) return false;
      requireProcessFrame(server.threads.current?.frame);
      const exportData = text === false ? sessions.typedExport(session) : undefined;
      const message = api.message(exportData?.text ?? String(text), typed && !exportData), dest = api.chatDestination(session);
      const generation = s.generation;
      return api.start('AI external agent', cancel => run(config, session, message, dest, cancel, exportData, () => {
        if (s.selected !== config || s.generation !== generation) throw error('The AI chat driver changed before this turn finished');
      }), session);
    },
  };
}
