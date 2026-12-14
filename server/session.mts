// Client sessions (spec §7.2, §7.4, §7.9, R14.13–R14.14): one Client per connection with the hello
// handshake, a send queue that drops a slow client past 4 MiB of edits, sel and msg, bulk frames written
// only as the socket drains, pings, and the dispatch of every message to the buffers, the sequencer and
// the E1 server commands (buffer-list, server-edit, undo) and form evaluation under a deadline.
import { createRequire } from 'node:module';
import { PROTO, MAX_LINE, LineReader, ProtoError, encode, isObj, str, int, rid as ridOf, ops as opsOf, undo as undoOf, CLIENT_QUEUE_CAP, PING_EVERY_MS, HELLO_TIMEOUT_MS, SEL_PER_SECOND, CHUNK } from './proto.mts';
import { randomId } from './journal.mts';
import { LOCAL_PRINCIPAL } from './agent-session-owner.mts';
import { fileCoding } from './files.mts';
import type net from 'node:net';
import type { By, CallResult, ClientKind, ErrorMsg, OutMessage, SchemeEvaluation, SelOutMsg, WireMessage } from './proto.mts';
import type { Server, Log } from './main.mts';
import type { SBuf } from './buffers.mts';

const require = createRequire(import.meta.url);

/* Deadlines in ms of runnable time (R14.13). */
export const DEADLINE_FRAME_MS = 2000;
export const DEADLINE_CLI_MS = 30000;

/* R4.14 definitional heads, for the image log (image.mts extends the set). */
export const DEFINITIONAL = new Set(['define', 'define-command', 'define-record-type', 'define-syntax', 'define-macro', 'define-minor-mode', 'define-derived-mode', 'defvar', 'defvar-local', 'defcustom', 'defface', 'set!', 'setq', 'setq-default', 'add-hook!', 'remove-hook!', 'advice-add', 'advice-remove', 'define-key', 'keymap-set', 'global-set-key', 'evil-define-key', 'evil-ex-define-cmd', 'define-snippet', 'put', 'provide', 'require']);

/** A logical editor frame, never shared with another frame or a reattached connection. */
export class EditorFrame {
  private readonly closing = new Set<() => void>();
  private retired = false;
  readonly client: Client;
  readonly id: number;
  constructor(client: Client, id: number) { this.client = client; this.id = id; }
  get closed() { return this.retired || this.client.closed; }
  onClose(fn: () => void) {
    if (this.closed) fn();
    else this.closing.add(fn);
    return () => this.closing.delete(fn);
  }
  close() {
    if (this.retired) return;
    this.retired = true;
    const fns = [...this.closing];
    this.closing.clear();
    for (const fn of fns) fn();
  }
}

export class Client {
  declare server: Server;
  declare socket: net.Socket;
  declare log: Log;
  private readonly encode: (obj: OutMessage) => string;
  /* The daemon-issued public writer ID, not the label announced in hello.cid. */
  declare cid: string | null;
  /* Who edwind authenticated the connection as; owns agent sessions, drafts, chats and jobs. Every connection
     arrives on edwind's own owner-only socket (edwin-front and Workbench relay without an identity), so it is the
     edwind user. */
  declare principal: string;
  /* Locations from an earlier connection must not follow a resumed writer. */
  private sourceConnection?: string;
  get sourceOwner() { return this.sourceConnection; }
  declare kind: ClientKind | null;
  declare device: string | null;
  declare session: string | null;
  declare caps: Record<string, unknown>;
  declare buffers: Set<SBuf>;
  declare closed: boolean;
  private detached = false;
  declare hello: boolean;
  declare queue: (string | Buffer)[]; // byte buffers count against the edit budget
  declare queued: number;
  declare writing: boolean;
  declare bulk: string[];
  declare selTimes: number[];
  private readonly calls = new Set<string>();
  private readonly historyCalls = new Map<string, { frame?: number; cancel(): void }>();
  private readonly frames = new Map<number, EditorFrame>();
  private frameHigh = 0;
  private liveRid: string | null = null;
  declare reader: LineReader;
  declare helloTimer: NodeJS.Timeout;
  declare pinger: NodeJS.Timeout;
  constructor(server: Server, socket: net.Socket, encoder: (obj: OutMessage) => string = encode) {
    this.server = server; this.socket = socket; this.log = server.log;
    this.encode = encoder;
    this.cid = null; this.principal = LOCAL_PRINCIPAL; this.kind = null; this.device = null; this.session = null; this.caps = {};
    this.buffers = new Set(); this.closed = false; this.hello = false;
    this.queue = []; this.queued = 0; this.writing = false; this.bulk = [];
    this.selTimes = [];
    this.reader = new LineReader((line, bytes) => this.onLine(line, bytes),
      () => this.send({ t: 'error', code: 'too_large', msg: `line longer than ${MAX_LINE} bytes` }),
      () => this.send({ t: 'error', code: 'not_text', msg: 'Protocol frame is not valid UTF-8' }));
    socket.on('data', (chunk: Buffer) => { try { this.reader.push(chunk); } catch (e) { this.fail(e); } });
    socket.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'ECONNRESET' && e.code !== 'EPIPE') this.log.warn('client', { cid: this.cid, error: e.code || e.message }); });
    socket.on('close', () => this.onClose());
    socket.on('drain', () => { this.writing = false; this.pump(); });
    this.helloTimer = setTimeout(() => { if (!this.hello) { this.log.info('client', { event: 'no hello', cid: null }); this.destroy(); } }, HELLO_TIMEOUT_MS);
    this.pinger = setInterval(() => { if (this.hello) this.send({ t: 'ping', rid: 'p' + Date.now() }); }, PING_EVERY_MS);
    this.pinger.unref();
  }
  /* Attribution (§7.9, R13.2). */
  by(): By {
    return { kind: this.kind!, cid: this.cid, device: this.device,
      ...(this.kind === 'cli' && this.session ? { session: this.session } : {}) };
  }
  deadlineMs(): number { return this.kind === 'cli' ? DEADLINE_CLI_MS : DEADLINE_FRAME_MS; }
  get guardedEdits(): boolean { return this.kind === 'frame' && this.caps.writerIdentity === true && this.caps.guardedEdit === true; }

  /* ---------- sending ---------- */
  /* Small frames: queued and written as the socket allows. */
  send(obj: OutMessage): void { if (this.closed) return; this.queue.push(this.encode(obj)); this.pump(); }
  /* edits, sel and msg count toward the slow-client cap (R14.14). */
  sendBulkish(obj: OutMessage): void {
    if (this.closed) return;
    const line = Buffer.from(this.encode(obj));
    this.queued += line.byteLength;
    /* Everything not yet on the wire counts: our queue and what Node holds for a socket that stopped draining. */
    const held = this.queued + this.socket.writableLength;
    if (held > CLIENT_QUEUE_CAP) {
      this.log.warn('client', { cid: this.cid, event: 'slow_client', queued: held });
      this.queue = []; this.queued = 0;
      try { this.socket.write(encode({ t: 'error', code: 'slow_client', msg: 'the client is not reading fast enough' })); } catch (e) { /* closing */ }
      this.destroy(); return;
    }
    this.queue.push(line); this.pump();
  }
  /* A resume is one burst; if its encoded history (including any older large
     entry) won't fit, send none of it and let open choose a chunked snapshot. */
  sendReplay(messages: Iterable<OutMessage>): boolean {
    const lines: Buffer[] = [];
    let remaining = CLIENT_QUEUE_CAP - this.queued - this.socket.writableLength;
    for (const msg of messages) {
      const line = Buffer.from(this.encode(msg));
      if ((remaining -= line.byteLength) < 0) return false;
      lines.push(line);
    }
    for (const line of lines) {
      this.queue.push(line); this.queued += line.byteLength; this.pump();
    }
    return true;
  }
  /* Bulk frames (snap, chunk, image): written one at a time, each after the previous one drained. */
  sendBulk(obj: OutMessage): void { if (this.closed) return; this.queue.push(this.encode(obj)); this.pump(); }
  pump() {
    if (this.closed || this.writing) return;
    while (this.queue.length && !this.closed) {
      const line = this.queue.shift()!;
      if (typeof line !== 'string') this.queued -= line.byteLength;
      if (!this.socket.write(line)) { this.writing = true; return; } // the drain event resumes
    }
  }
  destroy(): void {
    if (this.closed) return;
    this.onClose();
    try { this.socket.end(); } catch (e) { /* closing */ }
    setTimeout(() => this.socket.destroy(), 100).unref();
  }
  onClose(): void {
    if (this.detached) return;
    this.detached = true;
    this.closed = true; clearTimeout(this.helloTimer); clearInterval(this.pinger);
    for (const call of this.historyCalls.values()) call.cancel();
    this.server.buffers.seq.cancelHeld(this);
    for (const frame of this.frames.values()) frame.close();
    this.frames.clear();
    this.server.buffers.detachAll(this);
    this.server.clients.delete(this);
    for (const fn of this.server.disconnects) { try { fn(this); } catch (e) { this.log.error('client', { cid: this.cid, error: String((e as Error).stack || e) }); } }
    this.log.info('client', { event: 'disconnect', cid: this.cid, kind: this.kind });
  }
  fail(e: any): void { this.log.error('client', { cid: this.cid, error: e.stack || String(e) }); this.destroy(); } // any: whatever a data handler threw

  /* ---------- receiving ---------- */
  onLine(line: string, wireBytes: number): void {
    if (this.closed || !line.trim()) return;
    if (this.server.onInput) this.server.onInput(this);
    let msg: unknown;
    try { msg = JSON.parse(line); } catch (e) { this.send({ t: 'error', code: 'bad_request', msg: 'not JSON' }); return; }
    if (!isObj(msg) || typeof msg.t !== 'string') { this.send({ t: 'error', code: 'bad_request', msg: 'a message is an object with t' }); return; }
    const rid = (() => { try { return ridOf(msg); } catch (e) { return undefined; } })();
    const p = this.dispatch(msg as WireMessage, wireBytes);
    if (p && typeof (p as Promise<unknown>).then === 'function') (p as Promise<unknown>).catch(e => this.reportError(e, rid, msg as WireMessage));
  }
  reportError(e: any, rid: string | undefined, msg: WireMessage | undefined): void { // any: whatever dispatch threw
    if (e instanceof ProtoError) { const out: ErrorMsg = { t: 'error', code: e.code, msg: e.message, ...e.extra }; if (rid !== undefined) out.rid = rid; if (msg && typeof msg.buf === 'string' && out.buf === undefined) out.buf = msg.buf; if (msg && msg.t === 'edit' && Number.isInteger(msg.seq) && out.seq === undefined) out.seq = msg.seq as number; this.send(out); return; }
    this.log.error('dispatch', { cid: this.cid, t: msg && msg.t, error: e.stack || String(e) });
    const out: ErrorMsg = { t: 'error', code: 'bad_request', msg: 'internal error: ' + (e.message || String(e)) };
    if (rid !== undefined) out.rid = rid;
    this.send(out);
  }
  dispatch(msg: WireMessage, wireBytes?: number): unknown {
    try {
      if (this.closed) return;
      if (!this.hello) { if (msg.t !== 'hello') throw new ProtoError('bad_request', 'hello comes first'); return this.onHello(msg); }
      switch (msg.t) {
        case 'hello': throw new ProtoError('bad_request', 'already said hello');
        case 'ping': this.send({ t: 'pong', rid: msg.rid as string | undefined }); return;
        case 'pong': return;
        case 'open': return this.onOpen(msg);
        case 'close': {
          const buffers = this.server.buffers, id = str(msg, 'buf');
          this.server.debugger?.leaveThreads(this, id);
          try { buffers.close(this, buffers.get(id)); }
          catch (e) { if (!(e instanceof ProtoError) || e.code !== 'no_buffer') throw e; }
          return;
        }
        case 'edit': return this.onEdit(msg, wireBytes);
        case 'guarded-edit': return this.onGuardedEdit(msg, wireBytes);
        case 'sel': return this.onSel(msg);
        case 'save': case 'revert': case 'set-file-coding': return this.onFileOperation(msg);
        case 'review-save': return this.onReviewSave(msg);
        case 'save-as': return this.onSaveAs(msg, wireBytes);
        case 'review-revert': return this.onReviewRevert(msg);
        case 'projected-save': return this.onProjectedSave(msg);
        case 'call': return this.onCall(msg);
        case 'editor-frame-close': {
          const id = int(msg, 'frame');
          const frame = this.frames.get(id);
          if (frame) { this.frames.delete(id); frame.close(); }
          return;
        }
        case 'image?': return this.onImageQuery(msg);
        default: {
          if (msg.t === 'interrupt' && typeof msg.rid === 'string') {
            const call = this.historyCalls.get(msg.rid);
            if (call) { if (msg.frame === call.frame) call.cancel(); return; }
          }
          /* The E2 modules' message types (sample, tool_result, answer, interrupt, …); an unknown t is
             ignored (R7.4). */
          const h = this.server.handlers.get(msg.t);
          return h ? h(this, msg) : undefined;
        }
      }
    } catch (e) { this.reportError(e, (() => { try { return ridOf(msg); } catch (x) { return undefined; } })(), msg); }
  }
  onHello(msg: WireMessage): void {
    const proto = msg.proto;
    if (!Number.isInteger(proto)) throw new ProtoError('bad_request', 'hello.proto must be an integer');
    if (proto !== PROTO && proto !== PROTO - 1) { this.send({ t: 'error', code: 'proto', msg: `protocol ${proto} is not supported; this edwind speaks ${PROTO}` }); this.destroy(); return; }
    const label = str(msg, 'cid');
    if (!/^(?:[0-9a-fA-F]{8,64}|w-[0-9a-f]{32})$/.test(label)) throw new ProtoError('bad_request', 'invalid client label');
    const kind = str(msg, 'kind');
    if (!(['frame', 'cli', 'web'] as string[]).includes(kind)) throw new ProtoError('bad_request', 'kind must be frame, cli or web');
    const device = str(msg, 'device', true) || kind + ':' + label.slice(0, 8);
    const identity = this.server.writers.identify(kind as ClientKind, msg.writer, msg.resume);
    this.kind = kind as ClientKind; this.device = device;
    this.session = str(msg, 'session', true) || null; this.caps = isObj(msg.caps) ? msg.caps : {};
    this.cid = identity.writer;
    if (kind === 'frame') this.sourceConnection = randomId();
    if (msg.resume !== undefined)
      for (const other of this.server.clients) if (other !== this && other.cid === this.cid && !other.closed) {
        other.send({ t: 'error', code: 'writer_replaced', msg: 'Another connection resumed this writer. Reopen this frame.' });
        other.destroy();
      }
    this.hello = true; clearTimeout(this.helloTimer);
    const resume = this.caps.bootstrap;
    const bootstrap = kind === 'frame' && isObj(resume);
    const imageEpoch = this.server.image.servedEpoch();
    const caps: Record<string, unknown> = { fileCoding: true, ...(bootstrap ? { bootstrap: true } : {}) };
    if (kind === 'frame' && this.caps.boundDebugger === true) caps.boundDebugger = true;
    if (kind === 'frame' && this.caps.reviewedSave === true) caps.reviewedSave = true;
    if (this.guardedEdits && this.caps.saveAs === true) caps.saveAs = true;
    if (kind === 'frame' && this.caps.reviewedRevert === true) caps.reviewedRevert = true;
    if (kind === 'frame' && this.caps.lifecycleReview === true) caps.lifecycleReview = true;
    if ((kind === 'frame' || kind === 'cli') && this.caps.tangleReview === true) caps.tangleReview = true;
    if (kind === 'frame' && this.caps.boundedOpen === true) caps.boundedOpen = true;
    if (kind === 'frame' && this.caps.editorJobs === true) caps.editorJobs = true;
    if (kind === 'frame' && this.caps.historyReadCancel === true) caps.historyReadCancel = true;
    if (kind === 'frame' && this.caps.historyRestoreCancel === true) caps.historyRestoreCancel = true;
    if (this.guardedEdits) caps.guardedEdit = true;
    this.send({ t: 'welcome', proto: PROTO, ...identity, sourceOwner: this.sourceOwner, build: this.server.build, boot: this.server.boot, imageEpoch, gen: this.server.image.gen, caps });
    this.log.info('client', { event: 'connect', cid: this.cid, kind, device: this.device });
    if (this.server.stopping) { this.send({ t: 'error', code: 'shutting_down', msg: 'edwind is stopping' }); this.destroy(); return; }
    if (bootstrap) {
      const gen = resume.gen;
      this.bootstrap(resume.epoch === imageEpoch && typeof gen === 'number' && Number.isSafeInteger(gen) && gen >= 0 ? gen : 0);
    }
  }
  /* One hello exchange, with image replay still streamed in its normal bounded batches. */
  private bootstrap(from: number): void {
    const { anchors, debugger: dbg, image, notes } = this.server;
    let userInit = null, userInitError: string | undefined;
    try { userInit = anchors?.userInit() ?? null; }
    catch (e) { userInitError = e instanceof ProtoError ? e.message : 'could not read the file'; }
    this.sendBulk({ t: 'bootstrap-init', userInit, userInitError });
    image.sendAfter(this, from);
    this.sendBulk({ t: 'bootstrap-ready', stubs: dbg.primitiveStubs(), candidates: anchors?.candidates({ kind: 'wiki' }) ?? [], notesRoot: notes?.root ?? null });
  }
  onOpen(msg: WireMessage): Promise<void> {
    const rid = ridOf(msg), buf = str(msg, 'buf'), since = int(msg, 'since', true);
    const incarnation = str(msg, 'incarnation', true);
    if (since !== undefined && this.kind === 'frame' && this.caps.writerIdentity !== true)
      throw new ProtoError('proto', 'Frame replay requires authenticated writer continuity. Upgrade the frame.');
    this.server.debugger?.checkViewAccess(this, buf);
    const boundedBytes = int(msg, 'boundedBytes', true);
    if (boundedBytes !== undefined && (boundedBytes < 1 || boundedBytes > 16 * 1024 * 1024 || msg.create === true))
      throw new ProtoError('bad_request', 'Invalid bounded open');
    return this.server.buffers.open(this, msg as WireMessage & { buf: string }, { rid, since, incarnation, create: msg.create === true, boundedBytes });
  }
  onEdit(msg: WireMessage, wireBytes?: number): Promise<void> {
    const buf = str(msg, 'buf'), base = int(msg, 'base'), seq = int(msg, 'seq');
    const ops = opsOf(msg), undo = undoOf(msg);
    const sb = this.server.buffers.get(buf);
    return this.server.buffers.seq.edit(this, sb, { base, seq, ops, undo }, wireBytes).catch(e => { if (e instanceof ProtoError) { e.extra = { buf: sb.id, seq, ...e.extra }; } throw e; });
  }
  private async onGuardedEdit(msg: WireMessage, wireBytes?: number): Promise<void> {
    const rid = ridOf(msg), buf = str(msg, 'buf'), incarnation = str(msg, 'incarnation'), base = int(msg, 'base');
    const ops = opsOf(msg), undo = undoOf(msg);
    if (!rid || !incarnation || !Number.isSafeInteger(base) || !undo)
      throw new ProtoError('bad_request', 'guarded-edit needs a rid, source incarnation, exact base and undo group');
    const ver = await this.server.buffers.seq.guardedEdit(this, { t: 'guarded-edit', rid, buf, incarnation, base, ops, undo }, wireBytes);
    this.send({ t: 'result', rid, value: { ver } });
  }
  onSel(msg: WireMessage): void {
    const buf = str(msg, 'buf');
    const now = Date.now();
    this.selTimes = this.selTimes.filter(t => now - t < 1000);
    if (this.selTimes.length >= SEL_PER_SECOND) return; // throttled: presence is best effort
    this.selTimes.push(now);
    const sb = this.server.buffers.live(buf);
    if (!sb || !Array.isArray(msg.ranges)) return;
    const out: SelOutMsg = { t: 'sel', buf: sb.id, by: this.by(), ranges: msg.ranges };
    for (const c of sb.clients) if (c !== this) c.sendBulkish(out);
  }
  private async onProjectedSave(msg: WireMessage): Promise<void> {
    const rid = ridOf(msg), buf = str(msg, 'buf'), file = str(msg, 'file');
    const incarnation = str(msg, 'incarnation'), base = int(msg, 'base'), permit = str(msg, 'permit', true);
    if (!this.guardedEdits || !rid || !Number.isSafeInteger(base))
      throw new ProtoError('bad_request', 'projected-save needs negotiated guarded editing, a rid, and an exact source version');
    const buffers = this.server.buffers, sb = buffers.live(buf);
    if (!sb) throw new ProtoError('no_buffer', `${file}: no live source to save`);
    const request = { client: this, buf, file, incarnation, base };
    const value = permit === undefined ? await buffers.prepareProjectionSave(sb, request)
      : await buffers.save(sb, undefined, { projection: { ...request, permit } });
    if (permit !== undefined && sb.serverEdit) sb.serverEdit.saved = true;
    this.send({ t: 'result', rid, value });
  }
  private async onReviewSave(msg: WireMessage): Promise<void> {
    const frame = this.callingFrame(msg.frame), rid = ridOf(msg), base = int(msg, 'base');
    if (!frame || this.caps.reviewedSave !== true || !rid || !Number.isSafeInteger(base))
      throw new ProtoError('bad_request', 'review-save needs a negotiated editor frame, rid and source version');
    const buffers = this.server.buffers, sb = buffers.get(str(msg, 'buf')), grant = buffers.sourceGrant(this, sb);
    const action = str(msg, 'action', true);
    if (!action) {
      this.send({ t: 'result', rid, value: await buffers.prepareSaveReview(sb, frame, grant, base) });
      return;
    }
    if (action !== 'overwrite' && action !== 'revert') throw new ProtoError('bad_request', 'Unknown conflict review action');
    const review = buffers.consumeSaveReview(sb, frame, str(msg, 'permit'));
    const value = action === 'overwrite' ? await buffers.save(sb, undefined, { grant, review }) : await buffers.revert(sb, undefined, grant, review);
    if (action === 'overwrite' && sb.serverEdit) sb.serverEdit.saved = true;
    this.send({ t: 'result', rid, value });
  }
  private async onSaveAs(msg: WireMessage, wireBytes?: number): Promise<void> {
    const frame = this.callingFrame(msg.frame), rid = ridOf(msg), buf = str(msg, 'buf');
    if (!frame || !this.guardedEdits || this.caps.saveAs !== true || !rid)
      throw new ProtoError('bad_request', 'save-as needs a negotiated editor frame and rid');
    if (wireBytes !== undefined && wireBytes > CLIENT_QUEUE_CAP)
      throw new ProtoError('too_large', 'save-as exceeds the encoded byte budget');
    const buffers = this.server.buffers, sb = buffers.live(buf);
    if (!sb) throw new ProtoError('no_buffer', `No live save-as target ${buf}`);
    const permit = str(msg, 'permit', true);
    if (permit !== undefined) {
      const value = await buffers.commitSaveAs(sb, frame, permit, str(msg, 'text', true), msg.newline === true);
      if (sb.serverEdit) sb.serverEdit.saved = true;
      this.send({ t: 'result', rid, value });
    } else {
      const file = str(msg, 'file'), name = str(msg, 'name'), incarnation = str(msg, 'incarnation'), base = int(msg, 'base');
      if (!Number.isSafeInteger(base) || typeof msg.replace !== 'boolean')
        throw new ProtoError('bad_request', 'save-as preparation needs an exact target version and operation');
      const value = await buffers.prepareSaveAs(sb, frame, buffers.sourceGrant(this, sb),
        { buf, file, name, incarnation, base, replace: msg.replace });
      this.send({ t: 'result', rid, value });
    }
  }
  private async onReviewRevert(msg: WireMessage): Promise<void> {
    const frame = this.callingFrame(msg.frame), rid = ridOf(msg), base = int(msg, 'base');
    if (!frame || this.caps.reviewedRevert !== true || !this.guardedEdits || !rid || !Number.isSafeInteger(base))
      throw new ProtoError('bad_request', 'review-revert needs a negotiated editor frame and exact source version');
    const buffers = this.server.buffers, buf = str(msg, 'buf'), file = str(msg, 'file'), incarnation = str(msg, 'incarnation');
    const sb = buffers.live(buf);
    if (!sb || sb.file !== file || sb.incarnation !== incarnation || sb.ver !== base)
      throw new ProtoError('stale_base', `${file}: source changed before revert`);
    const grant = buffers.sourceGrant(this, sb), permit = str(msg, 'permit', true);
    let coding: EdFileCoding | undefined;
    try { coding = fileCoding(msg.coding); } catch (e) { throw new ProtoError('bad_request', e.message); }
    const value = permit === undefined ? await buffers.prepareRevert(sb, frame, grant, { buf, file, incarnation, base }, coding)
      : await buffers.commitRevert(sb, frame, grant, permit, coding);
    this.send({ t: 'result', rid, value });
  }
  async onFileOperation(msg: WireMessage): Promise<void> {
    const rid = ridOf(msg), buf = str(msg, 'buf');
    let coding: EdFileCoding | undefined;
    try { coding = fileCoding(msg.coding); } catch (e) { throw new ProtoError('bad_request', e.message); }
    if (msg.t === 'set-file-coding' && coding === undefined) throw new ProtoError('bad_request', 'A file coding system is required');
    if (msg.t === 'save' && coding !== undefined) throw new ProtoError('bad_request', 'Set the file coding system before saving');
    const buffers = this.server.buffers, sb = buffers.get(buf), grant = buffers.sourceGrant(this, sb);
    const value = msg.t === 'save' ? await buffers.save(sb, undefined, { grant })
      : msg.t === 'revert' ? await buffers.revert(sb, coding, grant)
      : await buffers.setFileCoding(sb, coding!, grant);
    if (msg.t === 'save' && sb.serverEdit) sb.serverEdit.saved = true;
    this.send({ t: 'result', rid, value });
  }
  onImageQuery(msg: WireMessage): void {
    const rid = ridOf(msg), from = int(msg, 'from');
    const value = this.server.image.sendAfter(this, from);
    this.send({ t: 'result', rid, value });
  }

  private callingFrame(id: unknown): EditorFrame | null {
    if (id === undefined || this.kind !== 'frame') return null;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      throw new ProtoError('bad_request', 'call.frame must be a positive integer');
    const have = this.frames.get(id);
    if (have) return have;
    if (this.closed || id <= this.frameHigh || this.frames.size >= 64)
      throw new ProtoError('bad_request', 'logical editor frame is closed or unavailable');
    const frame = new EditorFrame(this, id);
    this.frameHigh = id;
    this.frames.set(id, frame);
    return frame;
  }

  /* ---------- call (§7.4) ---------- */
  async onCall(msg: WireMessage): Promise<void> {
    const rid = ridOf(msg);
    if (rid === undefined) throw new ProtoError('bad_request', 'call needs a rid');
    if (this.calls.has(rid)) throw new ProtoError('bad_request', 'call rid is already in use');
    const ctx = { ...(isObj(msg.ctx) ? msg.ctx : {}), rid, editorFrame: this.callingFrame(msg.frame) };
    const args = Array.isArray(msg.args) ? msg.args : [];
    const buf = str(msg, 'buf', true);
    if (buf) this.server.debugger?.checkViewAccess(this, buf);
    let evaluation: SchemeEvaluation | undefined;
    if (typeof msg.form === 'string' && msg.evaluation !== undefined) {
      if (!isObj(msg.evaluation) || !this.server.threads) throw new ProtoError('bad_request', 'expected live Scheme evaluation options');
      const { source, step, repl } = msg.evaluation;
      if (step !== undefined && typeof step !== 'boolean') throw new ProtoError('bad_request', 'evaluation.step must be a boolean');
      if (repl !== undefined && typeof repl !== 'boolean') throw new ProtoError('bad_request', 'evaluation.repl must be a boolean');
      evaluation = { step, repl };
      if (source !== undefined) {
        if (!isObj(source)) throw new ProtoError('bad_request', 'evaluation.source must be an object');
        const file = str(source, 'file', true) ?? null;
        const line = int(source, 'line'), col = int(source, 'col', true);
        if (!line) throw new ProtoError('bad_request', 'evaluation.source.line starts at one');
        evaluation.source = { file, line, col };
        const token = int(source, 'token', true);
        if (token !== undefined) {
          if (!this.sourceOwner || !Number.isSafeInteger(token) || !token) throw new ProtoError('bad_request', 'Invalid editor source receipt');
          evaluation.source.binding = { token, owner: this.sourceOwner };
        }
      }
      if (this.liveRid !== null) throw new ProtoError('bad_request', 'A live Scheme evaluation is already active for this client');
      this.liveRid = rid;
    }
    this.calls.add(rid);
    let history: AbortController | undefined, unlisten: (() => void) | undefined;
    try {
      let out: CallResult | undefined;
      if (typeof msg.form === 'string') out = await this.server.evalForm(this, msg.form, ctx, buf, evaluation);
      else if (typeof msg.cmd === 'string') {
        if (typeof args[0] === 'string' && ['kill-buffer', 'server-edit'].includes(msg.cmd)) this.server.debugger?.checkViewAccess(this, args[0]);
        if (msg.cmd === 'buffer-history' && isObj(args[0]) && (args[0].action === 'inspect' || args[0].action === 'restore')) {
          if (this.historyCalls.size >= 128) throw new ProtoError('too_large', 'Too many concurrent history requests');
          const controller = history = new AbortController();
          const report = args[0].action === 'restore' ? 'Journal restore cancelled' : 'Journal inspection cancelled';
          const cancel = () => controller.abort(new ProtoError('bad_request', report));
          this.historyCalls.set(rid, { frame: ctx.editorFrame?.id, cancel });
          unlisten = ctx.editorFrame?.onClose(cancel);
        }
        out = await this.server.command(this, msg.cmd, args, ctx, buf, history?.signal);
      } else throw new ProtoError('bad_request', 'call needs cmd or form');
      if (out !== undefined) this.send({ t: 'result', rid, ...out });
    } catch (e) {
      // An interrupt during the durable write must not mask its actual failure.
      if (!history?.signal.aborted || e !== history.signal.reason) throw e;
      this.send({ t: 'result', rid, error: { condition: 'quit', report: history.signal.reason.message, restarts: [], backtrace: [] } });
    } finally {
      if (history) { unlisten?.(); this.historyCalls.delete(rid); }
      this.calls.delete(rid);
      if (evaluation) this.liveRid = null;
    }
  }
}
