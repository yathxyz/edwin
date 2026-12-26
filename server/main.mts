// edwind: Edwin's text daemon and Lisp machine, phase E1 (spec §6–§8, §13.1, §14, §15).
//
//   edwind --config edit.json                         run
//   edwind --config … --check                         verify every journal and snapshot offline (R15.12)
//   edwind --config … --export DIR                    write every live buffer's text to DIR (R15.12)
//   edwind --config … --write-roots                   print the write roots, one per line (for bin/edwind's flags)
//   edwind --config … --primitives                    print the primitive registry as JSON (R4.48)
//   edwind --help                                     the usage; bare edwind says to start one with edwin --daemon
//
// The process loads Edwin's core headless (host-node.cts), replays the journals, then listens on a local endpoint.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort } from 'node:worker_threads';
import { Authority, canonicalFilePath, expandHome } from './paths.mts';
import { daemonDefaults, resolveLocalEndpoint, checkLocalEndpointLength, prepareLocalEndpoint, verifyLocalEndpoint, removeLocalEndpoint, onProcessStop } from './platform.mts';
import { AgentAuthority, ProtectedFileError } from './agent-files.mts';
import { openPromptWriter, PromptStoreBusy } from './agent-startup.mts';
import { agentEncoder } from './agent-wire.mts';
import { Buffers } from './buffers.mts';
import { bufferHistory } from './buffer-history.mts';
import { Client } from './session.mts';
import { WriterIssuer, writerKeyDir } from './writer-identity.mts';
import { ImageLog, randomId, readJournal, jidPath, SNAP_NEW } from './journal.mts';
import { ProtoError } from './proto.mts';
import { legacyMixedText, readText, sha256, writeAtomic } from './files.mts';
import * as imageModule from './image.mts';
import * as notesModule from './notes.mts';
import * as threadsModule from './threads.mts';
import * as debugModule from './debug.mts';
import * as modelsModule from './models.mts';
import * as agentModule from './agent.mts';
import * as hubModule from './hub.mts';
import * as processModule from './process.mts';
import * as editorJobsModule from './editor-jobs.mts';
import * as anchorsModule from './anchors.mts';
import * as babelModule from './babel.mts';
import * as fsModule from './fs.mts';
import * as projectorModule from './projector.mts';
import * as brainModule from './brain.mts';
import * as agentSessionsModule from './agent-sessions.mts';
import { isPromptDraft } from './agent-prompts.mts';
import { TAG } from '../src/note-projector.mts';
import { lockdown, lockdownState } from './lockdown.mts';
import type { CallCtx, CallResult, Condition, SchemeEvaluation, WireMessage } from './proto.mts';
import type { HistEntry, Moved, SBuf } from './buffers.mts';
import type { Scheduler } from './threads.mts';
import type { Debugger } from './debug.mts';
import type { Notes } from './notes.mts';
import type { Models } from './models.mts';
import type { AiBoundary } from './ai.mts';
import type { Agents } from './agent.mts';
import type { Hub } from './hub.mts';
import type { Processes } from './process.mts';
import type { Anchors } from './anchors.mts';
import type { DaemonOptions } from './launch.mts';

/* src, loaded through host-node.cts, is outside this program's types: these name what the server holds of it. */
export type Ed = any; // any: the Edwin core (src) is outside this program's types
export type Lisp = any; // any: globalThis.L, the Scheme runtime of src, is outside this program's types
export type EdBuffer = any; // any: an Edwin buffer object of src (rope, mode, markers)
export type SchemeValue = any; // any: a value of the evaluator (src), of any Scheme type

/* The log (R15.10): one line per event with its fields. */
export type LogFields = Record<string, unknown>;
export type LogFn = (ev: string, fields?: LogFields) => void;
export interface Log { error: LogFn; warn: LogFn; info: LogFn; debug: LogFn }
export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

/* edit.json as loadConfig returns it (R15.4). */
export interface ModelBackendConfig { baseUrl?: string; credential?: string; [k: string]: unknown }
export type ModelsConfig = Record<string, ModelBackendConfig> & { tiers?: Record<string, string>; credentials?: Record<string, { origin: string }> };
export interface Config {
  socket: string;
  hubSocket: string | undefined;
  webSocket: string | undefined;
  stateDir: string;
  notesDir: string;
  configDir: string;
  host: string;
  logLevel: string;
  writablePaths: string[];
  refusePaths: string[];
  models: ModelsConfig;
  /* brain: `credential` is what the note projector writes with (server/projector.mts), `readCredential` what the
     brain-* commands read with, and `taskCredential` and `notesCredential` what they write with, and
     `reviewsCredential` what the card and review commands read and write with (server/brain.mts); without one,
     that part is off. `projector` selects which host may publish. */
  brain?: { url: string; credential?: string; readCredential?: string; taskCredential?: string; notesCredential?: string; reviewsCredential?: string; tags: string[]; noteTags: string[]; projector?: 'daemon' | 'standalone' };
  agentHub?: agentSessionsModule.AgentHubConfig;
  configFile?: string;
}

/* A server command (§4.6): the result object, a promise of one, or undefined for a delayed result. */
export type CommandFn = (client: Client, args: unknown[], ctx: CallCtx, buf: string | undefined) => CallResult | undefined | Promise<CallResult | undefined>;
/* A handler of a message type the session does not know (sample, tool_result, answer, …). */
export type MessageHandler = (client: Client, msg: WireMessage) => unknown;
export type StatusProvider = () => Record<string, unknown>;
/* An E2 module as main.mts installs it. */
export interface ServerModule { install(server: Server): Promise<void>; shutdown?(server: Server): Promise<void>; name?: string }

const require = createRequire(import.meta.url);
/* The E2 modules, installed in this order after the buffers are loaded; each exports install(server) and
   may export shutdown(server) and name. */
const MODULES: ServerModule[] = [imageModule, notesModule, threadsModule, debugModule, editorJobsModule, modelsModule, agentModule, hubModule, processModule, anchorsModule, babelModule, fsModule, projectorModule, brainModule];
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDWIN = path.join(HERE, '..');
export const BUILD = process.env.EDWIND_BUILD || 'dev';

/* ---------- log (R15.10): one line per event, never buffer text ---------- */
const LEVELS: Record<string, number> = { error: 0, warn: 1, info: 2, debug: 3 };
export function makeLog(level: string = 'info'): Log {
  const max = LEVELS[level] ?? 2;
  /* Written synchronously: the server runs on a worker thread, whose process.stderr is an asynchronous relay
     that can lose the last lines at exit. */
  const out = (lvl: LogLevel, ev: string, fields?: LogFields) => { if (LEVELS[lvl] > max) return; fs.writeSync(2, `${lvl} ${ev} ${JSON.stringify(fields || {})}\n`); };
  return { error: (e, f) => out('error', e, f), warn: (e, f) => out('warn', e, f), info: (e, f) => out('info', e, f), debug: (e, f) => out('debug', e, f) };
}

/* ---------- config (R15.4): edit.json, unknown fields refused ---------- */
const FIELDS = new Set(['socket', 'hubSocket', 'webSocket', 'stateDir', 'notesDir', 'configDir', 'writablePaths', 'refusePaths', 'models', 'brain', 'agentHub', 'host', 'logLevel']);
export function loadConfig(file: string): Config {
  let cfg: any; // any: edit.json as parsed, checked field by field below
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`cannot read ${file}: ${e.message}`); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${file}: not an object`);
  for (const k of Object.keys(cfg)) if (!FIELDS.has(k)) throw new Error(`${file}: unknown field ${JSON.stringify(k)}`);
  const str = <D extends string | undefined>(k: string, req: boolean, dflt?: D): string | D => { const v = cfg[k]; if (v === undefined || v === null) { if (req) throw new Error(`${file}: ${k} is required`); return dflt as D; } if (typeof v !== 'string' || !v) throw new Error(`${file}: ${k} must be a string`); return v; };
  const abs = <V extends string | undefined>(k: string, v: V): V => {
    if (v === undefined) return v;
    const p = expandHome(v);
    if (!path.isAbsolute(p)) throw new Error(`${file}: ${k} must be an absolute path`);
    return p as V;
  };
  const defaults = daemonDefaults();
  const out: Config = {
    socket: resolveLocalEndpoint(file, 'socket', str('socket', !defaults.socket, defaults.socket!)),
    hubSocket: resolveLocalEndpoint(file, 'hubSocket', str('hubSocket', false, undefined)),
    webSocket: resolveLocalEndpoint(file, 'webSocket', str('webSocket', false, undefined)),
    stateDir: abs('stateDir', str('stateDir', false, defaults.stateDir)),
    notesDir: abs('notesDir', str('notesDir', true)!),
    configDir: abs('configDir', str('configDir', false, defaults.configDir)),
    host: str('host', false, os.hostname()),
    logLevel: str('logLevel', false, 'info'),
    writablePaths: [], refusePaths: [], models: cfg.models || {},
  };
  for (const k of ['writablePaths', 'refusePaths'] as const) {
    const v = cfg[k] === undefined ? [] : cfg[k];
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new Error(`${file}: ${k} must be a list of paths`);
    out[k] = v.map((x: string) => abs(k, x));
  }
  for (const k of ['socket', 'hubSocket', 'webSocket'] as const) checkLocalEndpointLength(file, k, out[k]);
  /* models (§15.2, R15.4): backends `anthropic` and `openai` ({baseUrl, credential}), `tiers` (tier -> model) and
     `credentials` (name -> {origin}); a plain http URL only to loopback (R14.4). */
  const checkUrl = (k: string, v: string) => { let u; try { u = new URL(v); } catch (e) { throw new Error(`${file}: ${k} is not a URL`); } if (u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new Error(`${file}: ${k}: plain http only to loopback`); if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${file}: ${k} must be http or https`); };
  if (!out.models || typeof out.models !== 'object' || Array.isArray(out.models)) throw new Error(`${file}: models must be an object`);
  for (const [name, m] of Object.entries(out.models as Record<string, any>)) { // any: edit.json's models, checked here
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(`${file}: models.${name} must be an object`);
    if (name === 'tiers') { for (const [t, v] of Object.entries(m)) if (typeof v !== 'string' || !v) throw new Error(`${file}: models.tiers.${t} must be a model name`); continue; }
    if (name === 'credentials') { for (const [c, e] of Object.entries<any>(m)) { if (!/^[a-z0-9-]{1,32}$/.test(c)) throw new Error(`${file}: models.credentials: ${JSON.stringify(c)} is not a credential name`); if (!e || typeof e.origin !== 'string') throw new Error(`${file}: models.credentials.${c}.origin is required`); checkUrl(`models.credentials.${c}.origin`, e.origin); } continue; } // any: the credentials of edit.json, checked here
    if (m.baseUrl !== undefined) { if (typeof m.baseUrl !== 'string') throw new Error(`${file}: models.${name}.baseUrl must be a string`); checkUrl(`models.${name}.baseUrl`, m.baseUrl); }
    if (m.credential !== undefined && (typeof m.credential !== 'string' || !/^[a-z0-9-]{1,32}$/.test(m.credential))) throw new Error(`${file}: models.${name}.credential must be a credential name`);
  }
  /* brain: {url, credential, readCredential, taskCredential, notesCredential, reviewsCredential, tags, noteTags}.
     URL is http or https; where plain http may go is checked when a request is made. The credentials are
     edwind's alone: Scheme can name the ones under models.credentials, so none may be one of those.
     The projector belongs to edwind unless explicitly assigned to standalone Edwin. */
  if (cfg.brain !== undefined) {
    const b = cfg.brain;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error(`${file}: brain must be an object`);
    const credentials = ['credential', 'readCredential', 'taskCredential', 'notesCredential', 'reviewsCredential'] as const;
    for (const k of Object.keys(b)) if (!['url', ...credentials, 'tags', 'noteTags', 'projector'].includes(k)) throw new Error(`${file}: brain: unknown field ${JSON.stringify(k)}`);
    let u; try { u = new URL(b.url); } catch (e) { throw new Error(`${file}: brain.url is not a URL`); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${file}: brain.url must be http or https`);
    const models = out.models as Record<string, any>; // any: checked above
    for (const k of credentials) {
      const c = b[k];
      if (c === undefined) continue;
      if (typeof c !== 'string' || !/^[a-z0-9-]{1,32}$/.test(c)) throw new Error(`${file}: brain.${k} must be a credential name`);
      if (Object.keys(models.credentials || {}).includes(c) || Object.values(models).some(m => m && m.credential === c)) throw new Error(`${file}: brain.${k} ${JSON.stringify(c)} is also a models credential`);
    }
    if (credentials.every(k => b[k] === undefined)) throw new Error(`${file}: brain needs a credential (to project notes), a readCredential (to read), a taskCredential (to write tasks), a notesCredential (to write held notes) or a reviewsCredential (to read cards and write reviews)`);
    for (const k of credentials.slice(1)) if (b.credential !== undefined && b.credential === b[k]) throw new Error(`${file}: brain.${k} must not be the projector's: brain takes a projector's token on no other route`);
    if (b.projector !== undefined && b.projector !== 'daemon' && b.projector !== 'standalone') throw new Error(`${file}: brain.projector must be "daemon" or "standalone"`);
    if (b.projector === 'standalone' && !b.credential) throw new Error(`${file}: brain.projector needs brain.credential`);
    const { url, credential, readCredential, taskCredential, notesCredential, reviewsCredential, tags = [], noteTags = [], projector } = b;
    for (const [name, values] of Object.entries({ tags, noteTags })) {
      if (!Array.isArray(values) || !values.every(t => typeof t === 'string' && TAG.test(t))) throw new Error(`${file}: brain.${name} must be a list of brain tags such as ["roam"]`);
    }
    out.brain = { url, credential, readCredential, taskCredential, notesCredential, reviewsCredential, tags, noteTags, projector };
  }
  if (cfg.agentHub !== undefined) {
    out.agentHub = agentSessionsModule.validateAgentHub(cfg.agentHub);
    out.configFile = file; // Preserve the pathname that was opened, including '..' after a symlink.
  }
  return out;
}

/* ---------- the server ---------- */
export class Server {
  declare cfg: Config;
  declare log: Log;
  declare build: string;
  declare boot: string;
  declare clients: Set<Client>;
  readonly writers: WriterIssuer;
  declare stopping: boolean;
  declare auth: Authority;
  declare commands: Map<string, CommandFn>;
  declare handlers: Map<string, MessageHandler>;
  declare modules: ServerModule[];
  declare statusProviders: StatusProvider[];
  declare disconnects: ((client: Client) => void)[];
  declare started: number;
  declare image: ImageLog;
  private releasePromptWriter?: () => Promise<void>;
  /* Set by start(). */
  declare Ed: Ed;
  declare L: Lisp;
  declare buffers: Buffers;
  /* Set by listen(). */
  declare net: net.Server | undefined;
  /* Installed by the E2 modules in start(), in MODULES order. */
  declare threads: Scheduler;
  declare onInput: ((client: Client) => void) | undefined;
  declare debugger: Debugger;
  declare notes: Notes | null;
  declare models: Models;
  declare aiBoundary: AiBoundary;
  declare agents: Agents;
  declare hub: Hub;
  declare processes: Processes;
  declare anchors: Anchors | null;
  constructor(cfg: Config, log: Log) {
    this.cfg = cfg; this.log = log; this.build = BUILD; this.boot = randomId(8); this.clients = new Set(); this.stopping = false;
    /* The credential files are edwind's to read and nobody's to visit: a buffer of one would hand a key to every
       frame, and to a model through pi's tools (R14.6). */
    const credentials = modelsModule.credentialsDirectory();
    this.writers = new WriterIssuer(cfg.stateDir);
    const roots = { ...cfg, refusePaths: [...cfg.refusePaths, writerKeyDir(cfg.stateDir), ...(credentials ? [credentials] : [])] };
    this.auth = cfg.agentHub ? new AgentAuthority(roots, cfg.agentHub.tokenFile, cfg.configFile) : new Authority(roots);
    /* Extension points for the E2 modules (notes, models, hub, image, threads): server commands by name
       (§4.6; `call{cmd}` reaches them after the E1 switch in command()), handlers for message types the
       session does not know (`sample`, `tool_result`, …), and the installed modules, shut down in reverse. */
    this.commands = new Map(); this.handlers = new Map(); this.modules = [];
    /* status (R15.11): each provider returns fields merged into the `status` command's value. */
    this.statusProviders = [];
    /* Told each client that disconnected (onDisconnect). */
    this.disconnects = [];
    this.started = Date.now();
    if (!this.auth.agent) this.initState(cfg);
  }
  private initState(cfg: Config) {
    fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cfg.configDir, { recursive: true, mode: 0o700 });
    this.image = new ImageLog(path.join(cfg.stateDir, 'image.jsonl'), this.auth.agent);
    this.image.ensureEpoch(() => randomId(8));
  }
  /* Load Edwin's core headless and boot it (host-node.cts), then replay the image log (R4.19) and the journals. */
  async start(mode: 'run' | 'metadata' = 'run') {
    const agent = this.auth.agent;
    const guardedStorage = agent && fileStorage(path.join(this.cfg.stateDir, 'storage.json'), this.log, agent);
    if (agent && mode === 'run') this.releasePromptWriter = await openPromptWriter(agent, this.log);
    try {
      if (agent) this.initState(this.cfg);
      const { createHost, loadEdwin } = require(path.join(EDWIN, 'src/host-node.cts'));
      const storageFile = path.join(this.cfg.stateDir, 'storage.json');
      /* Safe mode (image.mts): after starts that did not settle, the shipped Scheme only, without init.scm. */
      const safe = this.image.bootGuard();
      const scmDir = path.join(EDWIN, 'scm');
      const host = createHost({ scmDir, configDir: this.cfg.configDir, storage: guardedStorage ?? fileStorage(storageFile, this.log) });
      /* Scheme loads, including user init, go through the same refusal list as visits. Use the
         regular-file reader so FIFO replacements cannot stall the evaluator and agent exclusions
         are checked on the descriptor, before reading. */
      const readChecked = (file: string): string | null => {
        try {
          const real = this.auth.checkRead(canonicalFilePath(expandHome(file)));
          const r = agent ? agent.readText(real) : readText(real);
          return r.disk.format.binary ? null : r.text;
        } catch (e) { if (e instanceof ProtectedFileError) throw e; return null; }
      };
      const readConfig = (dir: string, name: string) => { try { return readChecked(path.join(dir, name)); } catch { return null; } };
      host.readFile = readChecked;
      host.config = (name: string) => readConfig(scmDir, name);
      host.userConfig = (name: string) => readConfig(this.cfg.configDir, name);
      if (safe) { host.userConfig = () => null; this.log.warn('start', { event: 'safe_mode', reason: safe.reason }); }
      this.Ed = loadEdwin(host, { mode: 'gen', primitiveSources: true });
      this.L = (globalThis as any).L; // any: the core sets globalThis.L
      this.Ed.boot({ host, deferUserInit: true });
      await this.Ed.whenIdle();
      this.buffers = new Buffers({ Ed: this.Ed, auth: this.auth, stateDir: this.cfg.stateDir, log: this.log, inspect: mode === 'metadata' });
      if (agent && !agent.promptStore) await this.buffers.reload(e => isPromptDraft(agent.promptDir, e));
      else await this.buffers.reload();
      for (const m of MODULES) { await m.install(this); this.modules.push(m); }
      if (agent) { await agentSessionsModule.install(this, mode === 'metadata'); this.modules.push(agentSessionsModule); }
      /* Init can use the modules' primitives (including model backends and credential handles) and
         override their settings. An init error must not stop the daemon. */
      const initErr = this.Ed.loadUserInit();
      if (initErr) this.log.warn('start', { event: 'init_error', error: initErr });
      /* The image is replayed last, in the runtime its definitions were made in: a logged define may call a
         module's primitive (notes, models, processes, sessions) at definition time (R4.19). */
      this.image.replay(this);
    } catch (e) {
      if (this.releasePromptWriter) await this.releasePromptWriter();
      throw e;
    }
  }
  /* A server command: FN(client, args, ctx, buf) returns the result object ({value, msg?, out?} or {error}),
     a promise of one, or undefined for a delayed result. */
  defineCommand(name: string, fn: CommandFn) { this.commands.set(name, fn); }
  /* A handler for message type T from any client: FN(client, msg), may return a promise. */
  onMessage(t: string, fn: MessageHandler) { this.handlers.set(t, fn); }
  /* FN(client) when a client's connection closed, for a module that keeps something per client. */
  onDisconnect(fn: (client: Client) => void) { this.disconnects.push(fn); }
  /* The `status` command (R15.11): what a client shows of edwind's health.
     Modules add fields through statusProviders (notes: notesExists, notesGen; models: sample, models;
     threads: loopLagP95Ms, ackP95Ms). */
  status() {
    let journalBytes = 0;
    for (const sb of this.buffers.all()) if (sb.journal) journalBytes += sb.journal.bytes;
    const out: Record<string, unknown> & { loopLagP95Ms: number | null; ackP95Ms: number | null } = { version: this.build, build: this.build, boot: this.boot, uptimeMs: Date.now() - this.started, clients: this.clients.size, buffers: this.buffers.all().length, journalBytes, imageGen: this.image.gen, imageEpoch: this.image.epoch, loopLagP95Ms: null, ackP95Ms: null, notesExists: false, notesGen: 0, sample: false, models: {} };
    for (const p of this.statusProviders) { try { Object.assign(out, p()); } catch (e) { this.log.warn('status', { error: e.message }); } }
    return out;
  }

  /* ---------- the socket (R14.3) ---------- */
  listen() {
    const sock = this.cfg.socket, euid = prepareLocalEndpoint(sock);
    const encode = this.cfg.agentHub && agentEncoder(this.cfg.agentHub);
    const server = net.createServer({ allowHalfOpen: false }, socket => {
      const c = new Client(this, socket, encode);
      this.clients.add(c);
    });
    return new Promise<net.Server>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, () => {
        try {
          verifyLocalEndpoint(sock, euid);
        } catch (e) { server.close(); reject(e); return; }
        this.net = server;
        this.log.info('listen', { socket: sock, build: this.build, boot: this.boot, lockdown: lockdownState(), safe: this.image.safe ? this.image.safe.reason : undefined });
        this.image.settleLater();
        fs.writeSync(2, `listening on ${sock}\n`);
        resolve(server);
      });
    });
  }
  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    try {
      this.log.info('stop', {});
      const closed = this.net ? new Promise<void>(r => this.net!.close(() => r())) : null;
      for (const c of [...this.clients]) { c.send({ t: 'error', code: 'shutting_down', msg: 'edwind is stopping' }); c.destroy(); }
      if (closed) await closed;
      await this.Ed.jobs.shutdown();
      for (const m of [...this.modules].reverse()) if (m.shutdown) { try { await m.shutdown(this); } catch (e) { this.log.error('shutdown', { module: m.name || '?', error: e.message }); } }
      await this.buffers.shutdown();
      ((globalThis as typeof globalThis & { EdPool: { shutdown(): void } }).EdPool).shutdown();
      try { this.Ed.host.suspend(); } catch (e) { this.log.error('suspend', { error: e.message }); }
      if (this.net) { // Without it this is --primitives, and both belong to the edwind that serves the state directory.
        this.Ed.host.storage.flush?.();
        removeLocalEndpoint(this.cfg.socket);
      }
    } finally {
      if (this.releasePromptWriter) await this.releasePromptWriter();
    }
  }

  /* Stop cleanly and exit with RESTART_EXIT, after the caller's result has gone out: the service manager
     (Restart=on-failure) starts edwind again, which rebuilds the server image from the boot files, init.scm
     and the image log. Without one, edwind stays stopped until the next `edwin --daemon`. */
  restart(reason: string) {
    this.log.info('restart', { reason });
    for (const c of this.clients) if (c.hello && !c.closed && c.kind !== 'cli') c.send({ t: 'msg', text: `edwind restarts (${reason})`, level: 'info' });
    setTimeout(() => { this.stop().then(() => process.exit(imageModule.RESTART_EXIT), e => { this.log.error('stop', { error: e.message }); process.exit(1); }); }, 50);
  }

  /* ---------- evaluation (§7.4, R14.13, R4.15) ---------- */
  /* The forms of FORM run on a command thread for CLIENT (threads.mts); before the module is installed
     (image replay, tests of the bare server) they run directly. Resolves to the result object of §7.4. */
  evalForm(client: Client, form: string, ctx: CallCtx = {}, buf?: string, evaluation?: SchemeEvaluation): Promise<CallResult> {
    if (ctx.debugStop !== undefined) throw new ProtoError('bad_request', 'A debugger stop receipt requires a named debugger action');
    if (this.threads) return this.threads.evalForms(client, form, { ctx, buf, evaluation });
    return Promise.resolve(this.evalFormDirect(client, form));
  }
  evalFormDirect(client: Client, form: string): CallResult {
    const { L, Ed } = this;
    const S = L.S;
    const outParts: string[] = [];
    const port = S.makeOutputPort((s: string) => outParts.push(s), 'call');
    const saveEcho = Ed.E.echo; Ed.E.echo = '';
    const limit = S.watchdog.limitMs; S.watchdog.limitMs = client.deadlineMs();
    let value: SchemeValue, error: Condition | null = null;
    try {
      L.resetOps();
      const forms = L.readAll(form);
      value = S.withOutputTo(port, () => { let v: SchemeValue; for (const f of forms) v = L.ev(f); return v; });
      /* Definitional forms enter the image log and reach every frame (R4.14, R4.15; image.mts). */
      const note = this.image.record(client.by(), forms); if (note) Ed.E.echo = Ed.E.echo ? Ed.E.echo + '\n' + note : note;
    } catch (e) {
      error = this.conditionOf(e);
    } finally { S.watchdog.limitMs = limit; L.resetOps(); S.resetStack(); }
    const msg = Ed.E.echo; Ed.E.echo = saveEcho;
    const out = outParts.join('');
    if (error) { const r: CallResult = { error }; if (out) r.out = out; if (msg) r.msg = msg; this.log.info('call', { kind: client.kind, condition: error.condition }); return r; }
    const r: CallResult = { value: S.write(value) };
    if (out) r.out = out; if (msg) r.msg = msg;
    return r;
  }
  /* error of result (§7.4): {condition, report, restarts, backtrace}. */
  conditionOf(e: any): Condition { // any: whatever the evaluator threw
    const { L, Ed } = this;
    const S = L.S;
    let condition = 'error';
    if (e instanceof S.SchemeError) condition = e.kind === 'scheme-interrupt' && /ran for more than/.test(e.message) ? 'timeout' : e.kind;
    else if (e instanceof S.Raise) condition = 'raise';
    else if (e instanceof RangeError) condition = 'recursion-depth';
    else if (L.isQuit && L.isQuit(e)) condition = 'quit';
    const report = Ed.errorText(e);
    let backtrace: string[] = [];
    try { const bt = S.conditionBacktrace(e); if (bt) backtrace = bt.slice(0, 40).map((f: SchemeValue) => (f.proc && f.proc.procName ? f.proc.procName : 'anonymous') + (f.loc ? ` (${f.loc.file || ''}:${f.loc.line})` : '')); } catch (x) { /* no backtrace */ }
    return { condition, report, restarts: [], backtrace };
  }

  /* ---------- the E1 server commands (§4.6, §6.5, §13.1) ---------- */
  async command(client: Client, cmd: string, args: unknown[], ctx: CallCtx, buf: string | undefined, inspect?: AbortSignal): Promise<CallResult | undefined> {
    const B = this.buffers;
    switch (cmd) {
      case 'buffer-list': return { value: B.list() };
      case 'server-edit': {
        const id = typeof args[0] === 'string' ? args[0] : (() => { throw new ProtoError('bad_request', 'server-edit needs a buffer id'); })();
        const line = Number.isInteger(args[1]) ? args[1] as number : null;
        /* An old id of a renamed file edits the file where it is now, and waits as any other. */
        let r = B.resolve(id, true);
        if ((r as Moved).moved) r = B.resolve((r as Moved).moved, true);
        const sb = r as SBuf;
        if (!sb.serverEdit) sb.serverEdit = { waiters: [], saved: false, line };
        sb.lastOpen = Date.now();
        this.log.info('server-edit', { buf: sb.id, wait: !!ctx.wait, line });
        if (!ctx.wait) return { value: { buf: sb.id, exit: null } };
        const exit = await new Promise<number>(resolve => sb.serverEdit!.waiters.push(resolve));
        return { value: { buf: sb.id, exit } };
      }
      case 'server-edit-done': case 'server-edit-abort': {
        const sb = B.get((typeof args[0] === 'string' ? args[0] : buf) as string);
        const se = sb.serverEdit;
        if (!se) return { value: { buf: sb.id, waiting: false } };
        let exit;
        if (cmd === 'server-edit-done') {
          if (sb.file && sb.modified) await B.save(sb, undefined, { grant: B.sourceGrant(client, sb) });
          exit = 0;
        } else exit = 1;
        sb.serverEdit = null;
        for (const w of se.waiters) w(exit);
        return { value: { buf: sb.id, exit } };
      }
      case 'buffer-history': {
        if (typeof buf !== 'string' || args.length !== 1) throw new ProtoError('bad_request', 'buffer-history needs a buffer id and one request');
        return { value: await bufferHistory(client, B.get(buf), args[0], inspect) };
      }
      case 'undo': case 'undo-global': case 'undo-writer': {
        const sb = B.get((buf || args[0]) as string);
        const grant = B.sourceGrant(client, sb);
        B.checkSourceWrite(sb, grant);
        const me = client.by();
        let pick: (b: HistEntry) => unknown;
        if (cmd === 'undo') pick = b => b.by.cid === client.cid;
        else if (cmd === 'undo-global') pick = b => b.by && b.by.kind !== 'disk';
        else {
          const w = args[0];
          if (!w || typeof w !== 'object') throw new ProtoError('bad_request', 'undo-writer needs a writer (a by value)');
          if ('cid' in w && typeof w.cid === 'string') pick = b => b.by.cid === w.cid;
          else { const tag = JSON.stringify(w); pick = b => JSON.stringify(b.by) === tag; }
        }
        const r = await B.undoWhere(sb, pick, me, client.cid, grant);
        if (!r) return { value: false, msg: `No further undo information${cmd === 'undo' && client.cid !== null && sb.cut.has(client.cid) ? '; older changes are no longer kept' : ''}` };
        const msg = r.empty ? 'Undo (nothing left of that change)' : r.partial ? `Undo (partial: changed by ${r.by && r.by.kind})` : 'Undo';
        if (!r.empty) for (const c of sb.clients) if (c !== client) c.sendBulkish({ t: 'msg', text: msg, level: 'info' });
        return { value: { buf: sb.id, ver: r.ver, partial: r.partial }, msg };
      }
      case 'list-writers': {
        const sb = B.get((buf || args[0]) as string), seen = new Map();
        B.checkHistoryWrite(sb);
        for (const b of sb.history.entries.values()) {
          const key = b.by.cid ?? JSON.stringify(b.by);
          if (b.by.kind !== 'disk' || !seen.has(key)) seen.set(key, b.by); // a revert is by the disk, for the writer who asked
        }
        return { value: [...seen.values()] };
      }
      case 'kill-buffer': {
        const id = (typeof args[0] === 'string' ? args[0] : buf) as string;
        if (!this.debugger?.killBacktrace(client, id, ctx)) B.kill(B.get(id));
        return { value: true };
      }
      /* The board's file opener asks before it makes a page card (buffers.mts visitInfo). */
      case 'visit-id': {
        if (typeof args[0] !== 'string') throw new ProtoError('bad_request', 'visit-id needs a path');
        if (typeof args[1] === 'string') return { value: B.fileAlias(args[0], args[1]) };
        return { value: B.visitInfo(args[0]) };
      }
      /* rename-file (R4.49): [{src, dst}] as POST /api/mv sends it, or [src, dst]. */
      case 'rename-file': {
        const p = (args[0] && typeof args[0] === 'object' ? args[0] : { src: args[0], dst: args[1] }) as { src?: unknown; dst?: unknown; listed?: unknown; exact?: unknown };
        return { value: await B.rename(p.src, p.dst, p.listed, p.exact === true) };
      }
      case 'status': return { value: this.status() };
      default: {
        const fn = this.commands.get(cmd);
        if (fn) return fn(client, args, ctx, buf);
        if (ctx.debugStop !== undefined) throw new ProtoError('bad_request', 'Unknown debugger stop action');
        /* A Scheme command declared (:where 'server) runs on a command thread (R4.27). */
        if (this.threads && this.threads.isServerCommand(cmd)) return this.threads.runCommand(client, cmd, args, ctx, buf);
        if (this.L.isCommand(this.L.intern(cmd)))
          throw new ProtoError('bad_request', `${JSON.stringify(cmd)} is a frame command; run it from M-x in Edwin, not as a server command`);
        throw new ProtoError('bad_request', `unknown server command ${JSON.stringify(cmd)}`);
      }
    }
  }
}

/* Edwin's key-value store, kept as one JSON file in stateDir (settings and recentf; buffers are not in it). */
function fileStorage(file: string, log: Log, agent?: AgentAuthority) {
  let map = new Map<string, string>();
  // Through a symbolic link its target is written, as in an ordinary save. A link that leads nowhere is replaced.
  try { file = canonicalFilePath(file); } catch { /* read and written under its own name */ }
  if (agent) {
    // Refuse the startup collision before constructing a store whose flush would overwrite it.
    try { agent.checkNamed(file); }
    catch (e) {
      if (e instanceof ProtectedFileError) throw new Error('storage.json conflicts with a protected file');
      throw e;
    }
  }
  let unread = false; // a file that could not be read is kept beside the new one
  try { map = new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch (e) { if (e.code !== 'ENOENT') { unread = true; log.warn('storage', { error: e.message }); } }
  let timer: NodeJS.Timeout | null = null;
  const flush = () => { timer = null; try { if (unread && fs.existsSync(file)) fs.renameSync(file, `${file}.unread-${Date.now()}`); unread = false; writeAtomic(file, JSON.stringify(Object.fromEntries(map))); } catch (e) { log.warn('storage', { error: e.message }); } };
  const schedule = () => { if (!timer) timer = setTimeout(flush, 500); };
  return { get: (k: string) => (map.has(k) ? map.get(k) : null), set: (k: string, v: unknown) => { map.set(k, String(v)); schedule(); return true; }, remove: (k: string) => { map.delete(k); schedule(); }, keys: () => [...map.keys()], flush };
}

/* ---------- --check and --export (R15.12) ---------- */
export function check(cfg: Config, out = (s: string): unknown => process.stdout.write(s + '\n')) {
  const dir = path.join(cfg.stateDir, 'buffers');
  let bad = 0, n = 0;
  const OT = require(path.join(EDWIN, 'src/ot.ts'));
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(x => x.endsWith('.jsonl')) : []) {
    n++;
    const jid = f.slice(0, -6);
    try {
      const { header, batches, mv, fileState, torn, recovery } = readJournal(path.join(dir, f), true);
      if (recovery) throw recovery;
      let base = null;
      for (const ext of ['.snap', SNAP_NEW, '.saved']) { const p = jidPath(cfg.stateDir, jid, ext); if (fs.existsSync(p)) { const t = fs.readFileSync(p, 'utf8'); if (sha256(t) === header.base.sha256) { base = t; break; } } }
      const disk = mv.length ? mv[mv.length - 1].file : header.file;
      if (base === null && disk && fs.existsSync(disk)) {
        const state = fileState ?? header.fileState;
        const r = readText(disk, { known: state?.disk, followSymlink: true });
        const legacy = state ? undefined : legacyMixedText(r);
        if (sha256(r.text) === header.base.sha256) base = r.text;
        else if (legacy !== undefined && sha256(legacy) === header.base.sha256) base = legacy;
      }
      if (base === null && header.base.sha256 === sha256('')) base = '';
      if (base === null) { out(`${jid} ${header.id}: no snapshot, saved copy or file matches the journal base`); bad++; continue; }
      let text = base, ver = header.base.ver;
      for (const b of batches) {
        if (b.ver !== ver + 1) throw new Error(`version ${b.ver} after ${ver}`);
        text = OT.apply(text, b.ops); ver = b.ver;
      }
      out(`${jid} ${header.id}: ok, ${batches.length} batches, version ${ver}${torn ? ', torn last line dropped' : ''}`);
    } catch (e) { out(`${jid}: ${e.message}`); bad++; }
  }
  out(`${n} journals, ${bad} with problems`);
  return bad === 0;
}
export async function exportAll(cfg: Config, dir: string, log: Log): Promise<number> {
  const server = new Server(cfg, log);
  await server.start('metadata');
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  for (const sb of server.buffers.all()) {
    let name = sb.file ? sb.file.replace(/^\//, '').replace(/\//g, '%2F') : sb.id.replace(/[/:]/g, '%2F');
    if (Buffer.byteLength(name) > 255) name = sha256(name).slice(0, 16) + '…' + name.slice(-60); // too long for a file
    fs.writeFileSync(path.join(dir, name), sb.text, { mode: 0o600 }); n++;
  }
  await server.buffers.shutdown();
  return n;
}

/* ---------- main ---------- */
/* R4.45, R14.12: edwind never starts processes. Node's permission model would enforce this, but it also
   disables fsync and fdatasync (Node 22 and 24), which the journal and atomic save need (R8.3, R8.7). So the
   backstop is in-process: every function of child_process is replaced before anything else runs, for CJS
   and ESM importers alike. The Authority (paths.mts) is the real check on file writes. */
export function guardProcesses() {
  const cp = require('node:child_process');
  const refuse = () => { throw new Error('edwind never starts processes (R4.45)'); };
  for (const k of Object.keys(cp)) if (typeof cp[k] === 'function') { try { Object.defineProperty(cp, k, { value: refuse, writable: false, configurable: false }); } catch (e) { /* frozen */ } }
  syncBuiltinESMExports();
}

export async function run({ config, mode, exportDir }: DaemonOptions): Promise<number | undefined> {
  lockdown();
  guardProcesses();
  let cfg: Config;
  try { cfg = loadConfig(config); } catch (e) { fs.writeSync(2, `edwind: ${e.message}\n`); return 1; }
  const log = makeLog(cfg.logLevel);
  if (mode === 'roots') {
    const a = new Authority(cfg);
    for (const r of a.writeRootsForFlags()) process.stdout.write(r + '\n');
    process.stdout.write(path.dirname(cfg.socket) + '\n');
    return 0;
  }
  if (mode === 'check') return check(cfg) ? 0 : 1;
  if (mode === 'export') { const n = await exportAll(cfg, exportDir!, log); process.stdout.write(`${n} buffers exported to ${exportDir}\n`); return 0; }
  if (mode === 'primitives') {
    /* The registry (R4.48) needs the image with every module installed; nothing listens. */
    const server = new Server(cfg, makeLog('error'));
    await server.start('metadata');
    process.stdout.write(JSON.stringify(server.debugger.registry(), null, 1) + '\n');
    await server.stop();
    return 0;
  }
  let server = cfg.agentHub ? undefined : new Server(cfg, log);
  try { server ??= new Server(cfg, log); await server.start(); await server.listen(); }
  catch (e) {
    process.stderr.write(`edwind: ${e.message}\n`);
    if (server) log.error('start', { error: e.message });
    return e instanceof PromptStoreBusy ? e.exitCode : 1;
  }
  let stopping: Promise<void> | null = null;
  const stop = (sig: string) => { if (stopping) return; log.info('signal', { sig }); stopping = server!.stop().then(() => process.exit(0), e => { log.error('stop', { error: e.message }); process.exit(1); }); };
  if (isMainThread) onProcessStop(stop);
  else parentPort!.on('message', m => { if (m && m.t === 'stop') stop(m.sig); });
  process.on('uncaughtException', e => { log.error('uncaught', { error: e.stack || String(e) }); });
  process.on('unhandledRejection', (e: any) => { log.error('unhandled', { error: (e && e.stack) || String(e) }); }); // any: whatever was rejected
  return new Promise(() => {});
}

