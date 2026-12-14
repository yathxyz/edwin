// Node host adapter for the shared mesh HTTP agent registry.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { diffOps } from '../src/disk-merge.mts';
import { AgentRefusal, AgentSessionOwner, installAgentSessionCommands, isAgentLoopback, validateAgentHub as validateConfig } from './agent-session-owner.mts';
import type { AgentCaller, AgentHttp, AgentHubConfig, AgentView } from './agent-session-owner.mts';
import { installPrompts } from './agent-prompts.mts';
import type { SBuf } from './buffers.mts';
import { sha256 } from './files.mts';
import { randomId } from './journal.mts';
import type { Server, SchemeValue } from './main.mts';
import type { SchemeGen } from './threads.mts';
import type { Client } from './session.mts';

export type { AgentBackend, AgentHubConfig } from './agent-session-owner.mts';

export function validateAgentHub(value: unknown): AgentHubConfig {
  return validateConfig(value, raw => new URL(raw), path.isAbsolute);
}
/* The owner is the daemon-issued writer. A connection is no longer live once another one resumed its writer. */
export function callerOf(server: Server, c: Client): AgentCaller {
  return { writer: c.cid!, cli: c.kind === 'cli',
    live: () => !c.closed || ![...server.clients].some(other => other !== c && !other.closed && other.cid === c.cid) };
}
export const refusalError = (e: unknown) => e instanceof AgentRefusal
  ? { error: { condition: e.condition, report: e.message, restarts: [], backtrace: [] } } : undefined;

const modules = new WeakMap<Server, AgentSessions>();
export class AgentSessions extends AgentSessionOwner<SBuf> {
  private loopbackAgent?: http.Agent;
  stopPrompts?: () => Promise<void>;

  readonly server: Server;
  constructor(server: Server) {
    super({
      config: server.cfg.agentHub,
      http: { open: (url, method, headers, body, options) => this.openHttp(url, method, headers, body, options) },
      readCredential: () => server.auth.agent!.readCredential(),
      hash: sha256,
      onKill: fn => server.buffers.on('killed', sb => fn(sb.id)),
      get display() { return server.buffers.Ed.display; },
      publish: view => publishView(server, view),
      locals: id => server.buffers.byId.get(id)?.ed.agentLocals,
      updateLocals: (id, locals) => {
        const sb = server.buffers.byId.get(id);
        if (sb) { sb.ed.agentLocals = locals; server.buffers.sendMeta(sb); }
      },
      notify: (level, text, sid) => {
        const owner = sid === undefined ? undefined : this.owners.get(sid);
        for (const c of server.clients) if (c.hello && !c.closed && c.kind !== 'cli' && (!owner || c.cid === owner)) c.send({ t: 'msg', level, text });
      },
      debug: (method, status) => server.log.debug('agent-api', { method, status }),
      yieldTurn
    });
    this.server = server;
  }
  private connect(u: URL, method: string, headers: http.OutgoingHttpHeaders, receive: (res: http.IncomingMessage) => void, timeout?: number) {
    const options: http.RequestOptions = { method, headers, timeout };
    if (u.protocol === 'https:') return https.request(u, options, receive);
    if (isAgentLoopback(u.hostname)) {
      // Bypass the process-wide agent (which may use a proxy) and DNS for loopback HTTP.
      // Only the socket destination changes, never the API origin or Host header.
      options.agent = this.loopbackAgent ??= new http.Agent({ keepAlive: true, timeout: 5000 });
      if (u.hostname === 'localhost') { options.hostname = '127.0.0.1'; headers.host = u.host; }
    }
    return http.request(u, options, receive);
  }
  private openHttp(url: string, method: Parameters<AgentHttp['open']>[1], headers: Record<string, string>, body: string | undefined,
    { stream, timeoutMs, maxBytes }: Parameters<AgentHttp['open']>[4]): ReturnType<AgentHttp['open']> {
    type Reply = Awaited<ReturnType<AgentHttp['open']>['response']>;
    const { promise: response, resolve, reject } = Promise.withResolvers<Reply>();
    let incoming: http.IncomingMessage | undefined, failure: Error | undefined, ended = false, wake: (() => void) | undefined;
    const resume = () => { const next = wake; wake = undefined; next?.(); };
    const fail = (error: Error) => { if (!failure && !ended) { failure = error; reject(error); resume(); } };
    const unreachable = () => fail(new Error('Agent hub cannot be reached or did not answer; a write may already have acted'));
    const interrupted = () => fail(new Error('Agent hub response was interrupted'));
    const req = this.connect(new URL(url), method, headers, res => {
      incoming = res;
      if (!stream && Number(res.headers['content-length']) > maxBytes) {
        fail(Object.assign(new Error('Agent hub response exceeds the 32 MiB limit'), { retryable: false }));
        res.destroy(); return;
      }
      res.setEncoding('utf8');
      // Keep ingestion pull-based, leaving unread data subject to socket backpressure.
      res.on('readable', resume);
      res.once('end', () => { ended = true; resume(); });
      res.once('error', interrupted);
      res.once('close', () => { if (!ended) interrupted(); });
      resolve({ status: res.statusCode || 0, async next() {
        for (;;) {
          if (failure) throw failure;
          const chunk: string | null = res.read();
          if (chunk !== null) return chunk;
          if (ended) return null;
          await new Promise<void>(ready => { wake = ready; });
        }
      } });
    }, stream ? timeoutMs : undefined);
    if (stream) req.once('timeout', () => req.destroy());
    req.once('error', unreachable);
    req.once('close', () => { if (!incoming) unreachable(); });
    req.end(body);
    return { response, cancel() {
      if (ended || req.destroyed) return;
      unreachable(); req.destroy();
    } };
  }
  override stop() {
    super.stop(); this.loopbackAgent?.destroy();
  }
}

async function publishView(server: Server, view: AgentView): Promise<SBuf> {
  const { name, mode, text, valid, patch } = view;
  const B = server.buffers, id = 'name:' + name;
  const check = () => { if (!valid()) throw new Error('Agent view was closed; reopen it'); };
  check();
  server.debugger?.ownView(id, view.owner);
  const sb = B.byId.get(id) ?? B.create({ id, jid: randomId(), name, file: null, text: '', special: true });
  sb.ed.mode = mode; sb.setReadOnly('Agent session view is read-only');
  const old = sb.ed.agentLocals?.agentSession;
  const edits: [number, string, string][] = patch && old?.head === patch.previousHead && old?.epoch === patch.previousEpoch
    ? [[patch.start, sb.ed.rope.slice(patch.start, patch.start + patch.remove), patch.text]]
    : diffOps(sb.text, text);
  sb.ed.agentLocals = {};
  for (const [pos, del, ins] of edits) {
    for (const [body, deleting] of [[del, true], [ins, false]] as const) {
      for (let at = 0; at < body.length;) {
        check();
        let end = Math.min(body.length, at + 65536);
        if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
        const part = body.slice(at, end), point = deleting ? pos : pos + at;
        const entry = B.seq.applyBatch(sb, [[point, deleting ? part : '', deleting ? '' : part]], { kind: 'server', thread: 'agent sessions' });
        await B.seq.commit(sb, entry, null); await yieldTurn();
        at = end;
      }
    }
  }
  check();
  B.Ed.clearUndo(sb.ed); sb.ed.modified = false;
  if (!sb.replayMeta) {
    const oldMeta = sb.meta.bind(sb);
    sb.replayMeta = true;
    sb.meta = () => ({ ...oldMeta(), modified: false, locals: sb.ed.agentLocals || {} });
  }
  sb.ed.agentLocals = view.locals;
  B.sendMeta(sb); return sb;
}

export async function install(server: Server, registryOnly = false) {
  const hub = new AgentSessions(server); modules.set(server, hub);
  installAgentSessionCommands(hub, (name, fn) => server.defineCommand(name, async (c, args) => {
    try { return { value: hub.clean(await fn(args, callerOf(server, c))) }; }
    catch (e) { return refusalError(e) ?? { error: { condition: 'agent-hub-error', report: hub.cleanDiagnostic(String(e.message || e)), restarts: [], backtrace: [] } }; }
  }), (session, location) => {
    if (session.host !== server.cfg.host)
      throw new Error(`Tool file is on ${String(session.host ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')}, not this edwind host; open it there`);
    const file = path.resolve(session.cwd, location.path);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('Tool location is not a file');
    // resolve is the ordinary guarded visit; the stat above only checks the entry type.
    const found = server.buffers.resolve(file, false);
    if (!('id' in found)) throw new Error('Tool file moved');
    return found.id;
  });
  server.statusProviders.push(() => ({ agentHub: hub.status, agentSessions: hub.sessions.size, agentObserved: hub.observed.size }));
  const primitive = server.L.D('agent-session-open', 'sid', 'Materialise the shared transcript and return name:*Agent: SID* without starting an agent.', () => { throw new server.L.S.SchemeError('cannot-block', 'agent-session-open must run on a Scheme thread', []); });
  primitive.where = 'server';
  primitive.gen = function* ([sid]: SchemeValue[]): SchemeGen {
    const c = server.threads.current?.client;
    if (c) hub.own(sid, callerOf(server, c));
    return yield new server.L.S.Block(hub.open(sid), 'agent journal');
  };
  if (registryOnly) return;
  try { hub.stopPrompts = (await installPrompts(server, hub)).stop; }
  catch { server.log.error('agent-prompt', { error: 'Draft store unavailable' }); }
  hub.start();
}

export async function shutdown(server: Server) { const hub = modules.get(server); hub?.stop(); await hub?.stopPrompts?.(); }
