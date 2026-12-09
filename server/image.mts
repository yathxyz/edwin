// The image log (spec §4.4, R4.14–R4.21, R7.19, R13.9, §18.2 Q2): how one image spans many runtimes and
// survives restarts. It records definitions, not effects.
//
// image.jsonl in stateDir is one JSON object per line:
//   {t:"epoch", epoch, at}              the image epoch (R4.20); rewritten by reset, compaction and revert
//   {t:"form", gen, at, by, form}       one definitional form: its generation, the time, the caller's by()
//                                       (origin cli:<session> for wb eval, R13.9) and the form as `write` prints it
// A torn last line is dropped at load, and cut off the file before the next append. A replay failure is kept in
// memory on the entry (`failed`) and never written: the next start replays again.
//
// The epoch line also carries `gen`, the generation floor: after a rollback the entries' highest generation can
// be lower than the last one handed out, and generations never repeat.
//
// Generations (snapshots of the log) live in stateDir/generations: <id>.jsonl is a copy of image.jsonl as it
// was, index.jsonl one {id, gen, epoch, entries, bytes, sha256, build, at, origin, label, reason} line per copy.
// A copy is made at every start whose replay had no failure (the last good image), before compaction, revert,
// reset and rollback, and on request (image-checkpoint). Identical logs share one copy unless labelled. The
// newest EDWIND_IMAGE_GENERATIONS (32) are kept; labelled ones go last. A rollback replaces the log by a copy;
// the server image keeps what it has defined until it restarts (image-restart), frames rebuild at once.
//
// Safe mode (the recovery image): stateDir/boot.json counts starts that did not settle (listen, then
// EDWIND_BOOT_SETTLE_MS of uptime, or a clean stop). After two such starts in a row, or with EDWIND_SAFE=1,
// edwind boots the shipped Scheme only: no init.scm, no image replay, frames get only what is defined from
// then on. The log is kept, so image-generations and image-rollback repair it; image-restart leaves safe mode.
//
// The module installs the server commands image-log, image-compact, image-reset, image-save-to-init,
// image-problems, image-revert-entry, image-entries, image-checkpoint, image-generations, image-rollback and
// image-restart (§4.6, reached by call{cmd}), the server-only primitives %image-server?, %declare-definitional,
// %share-variable, %image-command, %image-record and %edwin-source, and the status fields.
// main.mts calls record() from evalForm and replay() from start(); session.mts calls sendAfter() for image?.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeAtomic, sha256 } from './files.mts';
import { canonicalFilePath, relativeFileId, windowsPathId } from './paths.mts';
import { ProtoError } from './proto.mts';
import { ProtectedFileError, type AgentAuthority } from './agent-files.mts';
import type { By, ImageMsg, VarMsg, EchoMsg } from './proto.mts';
import type { Server, Lisp, SchemeValue } from './main.mts';
import type { Client } from './session.mts';
import type { SBuf } from './buffers.mts';
import { ImageStore, argToJSON, imageOptions, LOG_BUFFER, originOf, resultToScheme, SERVER_BY, type ImageStorage } from '../src/image-store.mts';
export { GENERATIONS_DIR, HEADS, LOG_BUFFER, originOf, parseLog, type Generation, type ImageEntry } from '../src/image-store.mts';

type Scheme = Lisp['S'];
/* A shared variable as var{name, value} sends it. */
export interface SharedValue { name: string; value: unknown }
/* The result of an image server command. */
export interface ImageResult { value: unknown; msg?: string }
export type ImageCommand = (image: ImageLog, client: Client | null, args: unknown[]) => ImageResult | Promise<ImageResult>;

export const name = 'image';

/* Limits (R4.21); the environment lowers them for the gate suite. */
const imageLimits = imageOptions(k => process.env[k]);
export const ENTRY_MAX = imageLimits.entryBytes;
export const COMPACT_ENTRIES = imageLimits.compactEntries;
export const COMPACT_BYTES = imageLimits.compactBytes;
export const VAR_MAX = 64 * 1024;
export const GENERATIONS_KEEP = imageLimits.keep;
/* Starts that did not settle before safe mode (R4.19 amendment) and the uptime that settles one. */
export const SAFE_AFTER = 2;
const bootSettle = Number(process.env.EDWIND_BOOT_SETTLE_MS);
export const SETTLE_MS = Number.isFinite(bootSettle) && bootSettle > 0 ? bootSettle : 30_000;
/* The exit code of image-restart: the service manager (Restart=on-failure) starts edwind again. */
export const RESTART_EXIT = 75;
/* The shipped tree (share/edwin) that %edwin-source reads. */
const EDWIN_TREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LOG_BUFFER_ID = 'name:' + LOG_BUFFER;


export const randomEpoch = () => randomBytes(8).toString('hex');
/* What boot.json holds and what safe mode reports. */
export interface SafeMode { reason: string; unsettled: number }

/* A Scheme value as JSON for var{name, value} (R4.18): booleans, numbers, strings, proper lists and vectors
   (both arrays), hash tables with string keys (objects). Anything else is refused by name. */
export function toJSON(S: Scheme, v: SchemeValue, name: string): unknown {
  const bad = (what: string) => new S.SchemeError('error', `${name}: a shared variable holds JSON-serialisable values only; ${what}`, []);
  const conv = (x: SchemeValue): unknown => {
    if (x === true || x === false || typeof x === 'string') return x;
    if (typeof x === 'number') { if (!Number.isFinite(x)) throw bad(`${x} is not finite`); return x; }
    if (typeof x === 'bigint') { if (x > BigInt(Number.MAX_SAFE_INTEGER) || x < -BigInt(Number.MAX_SAFE_INTEGER)) throw bad(`${x} is beyond 2^53`); return Number(x); }
    if (x === S.NIL) return [];
    if (x instanceof S.Pair) { const out: unknown[] = []; let p = x; while (p instanceof S.Pair) { out.push(conv(p.car)); p = p.cdr; } if (p !== S.NIL) throw bad('an improper list'); return out; }
    if (Array.isArray(x)) return x.map(conv);
    if (x instanceof Map) { const o: Record<string, unknown> = {}; for (const [k, val] of x) { if (typeof k !== 'string') throw bad('a hash table key that is not a string'); o[k] = conv(val); } return o; }
    if (x instanceof S.Sym) throw bad(`the symbol ${x.name} (use a string)`);
    if (x === undefined) throw bad('an unbound value');
    throw bad(`${S.write(x)} has no JSON form`);
  };
  const json = conv(v);
  const bytes = Buffer.byteLength(JSON.stringify(json));
  if (bytes > VAR_MAX) throw new S.SchemeError('error', `${name}: a shared variable's value is at most ${VAR_MAX >> 10} KiB (this one is ${bytes} bytes)`, []);
  return json;
}
/* JSON back to a Scheme value (the inverse of toJSON): arrays become lists, objects hash tables. */
export function fromJSON(S: Scheme, j: unknown): SchemeValue {
  if (j === null || j === undefined) return false;
  if (Array.isArray(j)) return S.listOf(j.map(x => fromJSON(S, x)));
  if (typeof j === 'object') { const m = new Map(); for (const [k, v] of Object.entries(j)) m.set(k, fromJSON(S, v)); return m; }
  if (typeof j === 'number' && Number.isInteger(j)) return BigInt(j);
  return j;
}

function imageStorage(read: (file: string) => string): ImageStorage {
  return {
    join: path.join,
    read(file) { try { return read(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } },
    append(file, text) {
      const fd = fs.openSync(file, 'a', 0o600);
      try { fs.writeSync(fd, text); fs.fdatasyncSync(fd); } finally { fs.closeSync(fd); }
    },
    replace: writeAtomic,
    archive: fs.renameSync,
    remove: fs.unlinkSync,
    list(dir) { try { return fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } },
    exists: fs.existsSync,
    mkdir: dir => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); },
    bytes: Buffer.byteLength, hash: sha256, epoch: randomEpoch,
  };
}

export class ImageLog extends ImageStore {
  declare shared: Map<string, { doc: string | null }>;
  declare server: Server | null;
  declare refreshTimer: NodeJS.Timeout | null;
  declare epochTimer: NodeJS.Timeout | null;
  /* Set by bootGuard() when this start is in safe mode; safeFloor is the generation at boot (frames get only
     the entries after it). */
  declare safe: SafeMode | null;
  declare settleTimer: NodeJS.Timeout | null;
  private readonly agent?: AgentAuthority;
  constructor(file: string, agent?: AgentAuthority) {
    super(path.dirname(file), imageStorage(f => this.readContent(f)), imageLimits, {
      scheme: () => this.server!.L.S,
      build: () => this.server?.build ?? null,
      changed: reason => this.imageChanged(reason),
      warning: (reason, e) => this.server?.log.warn('image', { event: 'checkpoint', reason, error: (e as Error).message }),
    });
    this.agent = agent;
    this.shared = new Map(); this.server = null; this.refreshTimer = null; this.epochTimer = null;
    this.safe = null; this.settleTimer = null;
    this.load();
  }
  private readContent(file: string): string { return this.agent ? this.agent.withRead(file, fd => fs.readFileSync(fd, 'utf8')) : fs.readFileSync(file, 'utf8'); }

  /* ---------- safe mode ---------- */
  private bootFile() { return path.join(this.dir, 'boot.json'); }
  /* Called at start, before the boot files run: count this start and decide on safe mode. */
  bootGuard(env: NodeJS.ProcessEnv = process.env): SafeMode | null {
    let unsettled = 0;
    try { const o = JSON.parse(fs.readFileSync(this.bootFile(), 'utf8')); if (Number.isInteger(o.unsettled)) unsettled = o.unsettled; } catch (e) { /* first start, or torn */ }
    if (env.EDWIND_SAFE === '1') this.safe = { reason: 'EDWIND_SAFE=1', unsettled };
    else if (unsettled >= SAFE_AFTER) this.safe = { reason: `${unsettled} starts in a row ended before settling`, unsettled };
    writeAtomic(this.bootFile(), JSON.stringify({ unsettled: unsettled + 1, at: Date.now() }) + '\n');
    this.safeFloor = this.gen;
    return this.safe;
  }
  /* This start settled: listening for SETTLE_MS, or a clean stop. */
  settled() {
    if (this.settleTimer) { clearTimeout(this.settleTimer); this.settleTimer = null; }
    try { writeAtomic(this.bootFile(), JSON.stringify({ unsettled: 0, at: Date.now() }) + '\n'); } catch (e) { /* the next start counts one more */ }
  }
  settleLater() {
    if (this.settleTimer) return;
    this.settleTimer = setTimeout(() => { this.settleTimer = null; this.settled(); }, SETTLE_MS);
    this.settleTimer.unref();
  }
  /* The epoch frames see: in safe mode a different one, so a frame drops what it replayed from the full log. */
  servedEpoch(): string { return this.safe ? 'safe-' + this.epoch : this.epoch!; }

  /* ---------- the server side ---------- */
  /* Bind to the server once Edwin is loaded: the primitives of the Scheme side (emacs.scm, "image log"). */
  attach(server: Server) {
    if (this.server) return;
    this.server = server;
    const { L } = server, S = L.S;
    const serverOnly = (fn: SchemeValue) => { fn.where = 'server'; return fn; };
    serverOnly(L.D('%image-server?', '', '#t in the server image. Frames have no such primitive; emacs.scm tests for it.', () => true));
    serverOnly(L.D('%declare-definitional', 'symbol', 'Make forms whose head is SYMBOL definitional (R4.14): logged and replicated.', ([h]: SchemeValue[]) => { this.heads.add(S.sym(h, 'declare-definitional').name); return S.intern(S.sym(h).name); }));
    serverOnly(L.D('%share-variable', 'symbol [doc]', 'Replicate the global SYMBOL: every assignment broadcasts var{name, value} (R4.18).', ([n, doc]: SchemeValue[]) => this.shareVariable(S.sym(n, 'defvar-shared').name, typeof doc === 'string' ? doc : null)));
    serverOnly(L.D('%image-command', 'name . args', 'Run the image server command NAME (image-log, image-compact, image-reset, image-save-to-init, image-problems, image-revert-entry, image-entries) as the server.', ([n, ...args]: SchemeValue[]) => {
      const cmd: string = typeof n === 'string' ? n : S.sym(n, '%image-command').name;
      if (!COMMANDS[cmd]) throw new S.SchemeError('error', `%image-command: unknown command ${cmd}`, []);
      const r = COMMANDS[cmd](this, null, args.map(a => argToJSON(S, a)));
      if (r && typeof (r as Promise<ImageResult>).then === 'function') { (r as Promise<ImageResult>).catch(e => server.log.warn('image', { cmd, error: e.message })); return S.intern(cmd); }
      return resultToScheme(S, (r as ImageResult).value);
    }));
    serverOnly(L.D('%image-record', 'text [check]', 'Log the forms of TEXT, already evaluated in the server image, as image entries of the running thread (an agent, a command): persisted, replayed at start and sent to every frame. Every form must be definitional; returns the new generations. With CHECK true, only check that and return #t.', ([t, check]: SchemeValue[]) => {
      const text = S.str(t, '%image-record');
      const forms = L.readAll(text);
      if (!forms.length) throw new S.SchemeError('error', '%image-record: no form', []);
      for (const f of forms) if (!this.isDefinitional(f)) throw new S.SchemeError('error', `%image-record: ${S.write(f).slice(0, 80)} is not definitional (define, set!, define-key, add-hook!, ...); evaluate it with eval instead`, []);
      if (check !== undefined && check !== false) return true;
      const t0 = server.threads && server.threads.current;
      const by: By = t0 ? t0.by : SERVER_BY;
      const before = this.gen;
      const note = this.record(by, forms);
      if (note) throw new S.SchemeError('error', note, []);
      return S.listOf(this.after(before).map(e => BigInt(e.gen)));
    }));
    serverOnly(L.D('%edwin-find-source', 'name', 'Where the shipped Scheme (scm/*.scm) defines NAME: (file line), or #f. A textual scan for (define (NAME, (define NAME, (define-command (NAME and the like.', ([n]: SchemeValue[]) => {
      const nm = n instanceof S.Sym ? n.name : S.str(n, '%edwin-find-source');
      const esc = nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`^\\s*\\((?:define|define-command|define-syntax|define-macro|defvar|defcustom|define-minor-mode|define-derived-mode|define-pi-tool)\\s+\\(?'?${esc}(?=[\\s)])`);
      let names: string[] = []; try { names = fs.readdirSync(path.join(EDWIN_TREE, 'scm')).filter(f => f.endsWith('.scm')).sort(); } catch (e) { return false; }
      for (const f of names) {
        let text: string;
        try { text = this.readContent(path.join(EDWIN_TREE, 'scm', f)); } catch (e) { if (e instanceof ProtectedFileError) continue; throw e; }
        const lines = text.split('\n');
        const i = lines.findIndex(l => re.test(l));
        if (i >= 0) return S.listOf([`edwin/scm/${f}`, BigInt(i + 1)]);
      }
      return false;
    }));
    serverOnly(L.D('%edwin-source', 'file line [count]', 'COUNT lines (default 40, at most 400) of the shipped source FILE (as find-definition-location names it, edwin/scm/emacs.scm) from LINE. Read-only; nothing outside the shipped tree.', ([f, ln, n]: SchemeValue[]) => {
      const rel = S.str(f, '%edwin-source').replace(/^edwin\//, '');
      const outside = () => new S.SchemeError('error', `%edwin-source: ${rel} is not in the shipped tree`, []);
      let real: string;
      if (process.platform === 'win32') {
        try {
          if (windowsPathId(rel).kind !== 'relative') throw outside();
          const root = canonicalFilePath(EDWIN_TREE);
          real = canonicalFilePath(path.join(root, rel));
          const id = relativeFileId(real, root);
          if (id === null || id.toLowerCase().split('/').includes('node_modules')) throw outside();
        } catch { throw outside(); }
      } else {
        real = path.resolve(EDWIN_TREE, rel);
        if (!real.startsWith(EDWIN_TREE + path.sep) || rel.split('/').includes('node_modules')) throw outside();
      }
      let text: string;
      try { text = this.readContent(real); } catch (e) { throw new S.SchemeError('error', e instanceof ProtectedFileError ? e.message : `%edwin-source: no file ${rel}`, []); }
      const lines = text.split('\n'), from = Math.max(1, Number(ln) || 1), count = Math.min(400, Math.max(1, n === undefined ? 40 : Number(n) || 40));
      return lines.slice(from - 1, from - 1 + count).map((l, i) => `${from + i}: ${l}`).join('\n');
    }));
  }
  /* Replay the log after the boot files (R4.19, R15.9): a failing form is kept, marked and never stops the start.
     In safe mode nothing is replayed. A start whose replay had no failure is copied as a generation (the last
     good image), unless the newest one has the same entries. */
  replay(server: Server) {
    this.attach(server);
    const { L, Ed, log } = server;
    if (this.safe) { log.warn('image', { event: 'safe_mode', reason: this.safe.reason, entries: this.entries.length, gen: this.gen }); return; }
    const failed = Ed.proc.replay(() => this.replayEntries(form => {
      try { L.resetOps(); L.evalText(form); } finally { L.resetOps(); L.S.resetStack(); }
    }, Ed.errorText, (entry, error) => log.warn('image', { event: 'replay_failed', gen: entry.gen, error })));
    log.info('image', { event: 'replay', entries: this.entries.length, failed, epoch: this.epoch, gen: this.gen });
    if (!failed && this.entries.length) { try { this.checkpoint({ reason: 'start' }); } catch (e) { log.warn('image', { event: 'checkpoint', error: e.message }); } }
  }

  /* After evalForm evaluated FORMS (read data) without a condition, for a client (BY is its by()) or a thread
     (%image-record): log and broadcast the definitional ones (R4.15). Returns a note for the echo area, or null. */
  record(by: By, forms: SchemeValue[]): string | null {
    const { L, log } = this.server!, S = L.S;
    const notes: string[] = [], texts: string[] = [], gens: number[] = [];
    for (const f of forms) {
      if (!this.isDefinitional(f)) continue;
      const text: string = S.write(f);
      const bytes = Buffer.byteLength(text);
      if (bytes > ENTRY_MAX) { notes.push(`Not logged to the image: a form of ${bytes} bytes is over the ${ENTRY_MAX >> 10} KiB limit (R4.21)`); log.warn('image', { event: 'too_large', bytes, by: by.kind }); continue; }
      const entry = this.append(text, by);
      texts.push(text); gens.push(entry.gen);
      log.info('image', { gen: entry.gen, by: by.kind });
    }
    if (texts.length) {
      this.broadcast({ t: 'image', gen: gens[gens.length - 1], forms: texts });
      if (by.kind === 'cli' || by.kind === 'agent') { // Q2: every frame hears that an agent or a shell changed the image
        const names = texts.map(t => this.nameOf(t) || (t.length > 60 ? t.slice(0, 57) + '...' : t)).join(', ');
        this.broadcast({ t: 'msg', text: `Image changed by ${originOf(by)}: ${names} (M-x image-log)`, level: 'info' }, true);
      }
      this.scheduleRefresh();
      if (this.overLimit()) this.compact({ auto: true });
    }
    return notes.length ? notes.join('\n') : null;
  }
  /* To every frame and web client (never cli): image, var and msg (R4.15, R4.18). */
  broadcast(obj: ImageMsg | VarMsg | EchoMsg, bulkish = false) {
    for (const c of this.server!.clients) if (c.hello && !c.closed && (c.kind === 'frame' || c.kind === 'web')) { if (bulkish) c.sendBulkish(obj); else c.sendBulk(obj); }
  }
  /* image?{from} (§7.4): the entries after FROM as image messages of at most 100 forms, then the current
     value of every shared variable (an assignment made inside a procedure is not a logged form). */
  sendAfter(client: Client, from: number): { gen: number } {
    if (this.safe && client.kind !== 'cli' && from <= this.safeFloor) client.sendBulkish({ t: 'msg', text: `edwind is in safe mode (${this.safe.reason}): init.scm and the image log were not run. M-x image-generations, image-rollback, image-restart`, level: 'warn' });
    const entries = this.after(this.safe ? Math.max(from, this.safeFloor) : from);
    for (let i = 0; i < entries.length; i += 100) { const slice = entries.slice(i, i + 100); client.sendBulk({ t: 'image', gen: slice[slice.length - 1].gen, forms: slice.map(e => e.form) }); }
    if (client.kind !== 'cli') for (const v of this.sharedValues()) client.sendBulk({ t: 'var', ...v });
    return { gen: this.gen };
  }

  /* ---------- shared variables (R4.18) ---------- */
  shareVariable(name: string, doc: string | null): SchemeValue {
    const { L } = this.server!, S = L.S;
    const box = S.gbox(name);
    const desc = Object.getOwnPropertyDescriptor(box, 'value');
    let cur: SchemeValue = desc && desc.get ? desc.get.call(box) : box.value;
    if (cur !== undefined) toJSON(S, cur, name); // the initial value must be shareable too
    this.shared.set(name, { doc });
    L.magic(name, () => cur, (v: SchemeValue) => { const json = toJSON(S, v, name); cur = v; this.broadcast({ t: 'var', name, value: json }); }, doc || undefined);
    if (cur !== undefined) this.broadcast({ t: 'var', name, value: toJSON(S, cur, name) });
    return S.intern(name);
  }
  /* The current values, for a client that (re)connects. */
  sharedValues(): SharedValue[] {
    const { L } = this.server!, S = L.S, out: SharedValue[] = [];
    for (const name of this.shared.keys()) { let v: SchemeValue; try { v = L.get(name); } catch (e) { continue; } if (v !== undefined) { try { out.push({ name, value: toJSON(S, v, name) }); } catch (e) { /* not shareable now */ } } }
    return out;
  }

  /* ---------- managing the world (R4.20, R4.21, Q2) ---------- */
  /* A new epoch after the log changed shape: the file is rewritten under it, and frames and web clients
     on the old epoch are told and disconnected so they reconnect and rebuild (R7.19).
     Defer their disconnect until the caller's result goes out; new clients already get the new epoch. */
  private imageChanged(reason: string) {
    this.server!.log.info('image', { event: 'epoch', reason, epoch: this.epoch, entries: this.entries.length, gen: this.gen });
    this.scheduleRefresh();
    if (this.epochTimer) clearTimeout(this.epochTimer);
    const stale: Client[] = [];
    for (const c of this.server!.clients) {
      if (c.hello && !c.closed && (c.kind === 'frame' || c.kind === 'web')) stale.push(c);
    }
    this.epochTimer = setTimeout(() => {
      this.epochTimer = null;
      for (const c of stale) if (!c.closed) { c.send({ t: 'msg', text: `Image ${reason}: the frame runtime restarts`, level: 'info' }); c.destroy(); }
    }, 20);
    this.epochTimer.unref();
  }
  /* Append the live entries to <configDir>/init.scm, then reset (R4.20). Failed entries go in as comments. */
  saveToInit(configDir: string) {
    this.agent?.checkNamed(path.join(configDir, 'init.scm'));
    return super.saveToInit(configDir);
  }

  render() { return super.render(this.safe?.reason); }
  /* The shared buffer for the log, made on demand: Edwin's read-only special buffer, shared as name:*image-log*. */
  logBuffer(create: boolean): SBuf | null {
    const { Ed, buffers } = this.server!;
    let sb = buffers.byId.get(LOG_BUFFER_ID);
    if (sb || !create) return sb || null;
    const ed = Ed.getBufferCreate(LOG_BUFFER); ed.mode = 'special-mode'; ed.readOnly = true;
    sb = buffers.resolve(LOG_BUFFER_ID, false) as SBuf;
    sb.readOnly = 'server special buffer';
    return sb;
  }
  /* Put the current rendering in the buffer as one server batch, so attached clients see it (R6.4). */
  async refresh(create = false): Promise<SBuf | null> {
    const sb = this.logBuffer(create);
    if (!sb) return null;
    await this.server!.buffers.replaceText(sb, this.render(), SERVER_BY);
    sb.savedText = sb.text; sb.savedHash = sha256(sb.savedText); // a rendering is never "modified"
    return sb;
  }
  scheduleRefresh() {
    if (this.refreshTimer || !this.server || !this.server.buffers || !this.server.buffers.byId.has(LOG_BUFFER_ID)) return;
    this.refreshTimer = setTimeout(() => { this.refreshTimer = null; this.refresh().catch(e => this.server!.log.warn('image', { event: 'refresh', error: e.message })); }, 0);
  }
}

/* The server commands: (image, client or null, args) -> result. */
const needForce = (args: unknown[], cmd: string) => { const a = args[0]; if (a === true || (a && typeof a === 'object' && (a as { force?: unknown }).force === true)) return; throw new ProtoError('bad_request', `${cmd} needs {force: true}: the caller confirms`); };
const COMMANDS: Record<string, ImageCommand> = {
  'image-log': async (image, client) => {
    const sb = (await image.refresh(true))!;
    if (client) client.send({ t: 'display', buf: sb.id, how: 'other-window' });
    return { value: { buf: sb.id, entries: image.entries.length, gen: image.gen }, msg: `Image log: ${image.entries.length} entries` };
  },
  'image-entries': image => ({ value: image.list() }),
  'image-problems': image => { const p = image.problems(); return { value: p, msg: p.length ? `${p.length} image entr${p.length === 1 ? 'y' : 'ies'} failed at replay` : 'Every image entry replayed' }; },
  'image-compact': image => { const r = image.compact(); return { value: r, msg: `Image compacted: ${r.dropped} superseded entr${r.dropped === 1 ? 'y' : 'ies'} dropped, ${r.kept} kept` }; },
  'image-reset': (image, client, args) => { needForce(args, 'image-reset'); const r = image.reset(); return { value: r, msg: `Image reset; the old log is ${path.basename(r.archived)}` }; },
  'image-save-to-init': (image, client, args) => { needForce(args, 'image-save-to-init'); const r = image.saveToInit(image.server!.cfg.configDir); return { value: r, msg: `${r.saved} entr${r.saved === 1 ? 'y' : 'ies'} appended to ${r.file}; image reset` }; },
  'image-revert-entry': (image, client, args) => {
    const a = args[0], gen = Number.isInteger(a) ? a as number : (a && typeof a === 'object' && Number.isInteger((a as { gen?: unknown }).gen) ? (a as { gen: number }).gen : null);
    if (gen === null) throw new ProtoError('bad_request', 'image-revert-entry needs {gen}');
    const r = image.revertEntry(gen);
    if (!r) throw new ProtoError('bad_request', `no image entry with generation ${gen}`);
    return { value: r, msg: `Image entry ${gen} reverted; frames rebuild without it (the server keeps it until restart)` };
  },
  /* Generations: [label] or {label}. */
  'image-checkpoint': (image, client, args) => {
    const a = args[0], label = typeof a === 'string' ? a : (a && typeof a === 'object' && typeof (a as { label?: unknown }).label === 'string' ? (a as { label: string }).label : null);
    const r = image.checkpoint({ label: label || null, reason: 'checkpoint', by: client ? client.by() : SERVER_BY });
    return { value: r.generation, msg: r.made ? `Image generation ${r.generation.id}: ${r.generation.entries} entries` : `The image is unchanged since generation ${r.generation.id}` };
  },
  'image-generations': image => { const g = image.generations(); return { value: g, msg: g.length ? `${g.length} image generations, newest ${g[g.length - 1].id}` : 'No image generation yet' }; },
  /* [id, force, restart] or {id, force, restart}: replace the log by generation ID, then optionally restart. */
  'image-rollback': (image, client, args) => {
    const a = args[0];
    const o = (a && typeof a === 'object' && !Array.isArray(a) ? a : { id: a, force: args[1], restart: args[2] }) as { id?: unknown; force?: unknown; restart?: unknown };
    if (!Number.isInteger(o.id)) throw new ProtoError('bad_request', 'image-rollback needs {id} (image-generations lists them)');
    if (o.force !== true) throw new ProtoError('bad_request', 'image-rollback needs {force: true}: the caller confirms');
    const r = image.rollback(o.id as number, client ? client.by() : SERVER_BY);
    if (!r) throw new ProtoError('bad_request', `no image generation ${o.id}`);
    const restart = o.restart === true;
    if (restart) image.server!.restart(`image rolled back to generation ${r.id}`);
    return { value: { ...r, restart }, msg: `Image rolled back to generation ${r.id} (${r.entries} entries; the log before it is generation ${r.before}). ${restart ? 'edwind restarts' : 'Frames rebuild now; the server keeps its definitions until M-x image-restart'}` };
  },
  'image-restart': (image, client, args) => { needForce(args, 'image-restart'); image.server!.restart('image-restart'); return { value: { exit: RESTART_EXIT }, msg: 'edwind restarts: the server image is rebuilt from the boot files, init.scm and the image log' }; },
};

export async function install(server: Server) {
  const image = server.image;
  image.attach(server);
  for (const [cmd, fn] of Object.entries(COMMANDS)) server.defineCommand(cmd, (client, args) => fn(image, client, args || []));
  server.statusProviders.push(() => ({ imageGen: image.gen, imageEpoch: image.epoch, imageEntries: image.entries.length, imageBytes: image.bytes, imageProblems: image.problems().length, imageSafe: image.safe, imageGenerations: image.generations().length }));
}
export async function shutdown(server: Server) {
  const image = server.image;
  if (image.refreshTimer) { clearTimeout(image.refreshTimer); image.refreshTimer = null; }
  if (image.epochTimer) { clearTimeout(image.epochTimer); image.epochTimer = null; }
  image.settled();
}
