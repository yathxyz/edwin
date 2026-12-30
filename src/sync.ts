/* Edwin's protocol client (spec 6.3, 7, 9.5; R6.3, R6.7-R6.10, R6.15-R6.19, R7.12-R7.19): the replica side of
   edwind's edit protocol, and served-mode boot (Ed.bootServed).

   A shared buffer is an Edwin Buffer whose text is driven by the protocol: b.shared, b.id (the buffer id),
   b.sver (the last server version applied), b.inflight (the one unacknowledged batch), b.queue (later local
   batches, rebased on inflight), b.hist (sequenced batches since open), b.meta (file, mode, anchors, ...)
   and b.presence (other writers' cursors). The transform is src/ot.ts, used exactly as the test
   model test/ot-sim.mts Client does. Every text change goes through Ed.applyOps (R6.8): local
   commands reach this file through hooks.applied, remote batches are applied with it.

   Loaded after ot.ts in both runtimes; it does nothing until Ed.sync.start or Ed.bootServed is called,
   so edwind and the headless tests carry it inert. */
(function () {
'use strict';
/* edwind's messages as this client reads them (server/proto.mts, section 7) */
type SyncBy = {
  kind: 'frame' | 'cli' | 'web' | 'disk' | 'server' | 'agent'; cid?: string | null; device?: string | null; session?: string; thread?: string; agent?: string; tab?: unknown;
};
type SyncCondition = { condition: string; report: string; restarts?: unknown[]; backtrace?: string[]; unknownOutcome?: true; unsent?: true; thread?: number; reviewConflict?: true };
type SyncAnchor = { id: string; pos: number; label?: string };
type SyncMeta = { file: string | null; mode: string; modified: boolean; readOnly: string | boolean; saved: number; diskChanged: string | null; eol: 'lf' | 'crlf'; fileFormat?: EdFileFormat | null; fileIdentity?: string | null; anchors: SyncAnchor[]; textFaces?: [number, number, string][]; locals: Record<string, unknown>; ver: number; incarnation?: string };
type SyncWelcomeMsg = { t: 'welcome'; proto: number; writer?: string; resume?: string; sourceOwner?: string; build: string; boot: string; imageEpoch: string; gen: number; caps: Record<string, unknown> & { agentHub?: { steer: boolean } } };
type SyncBootstrapInitMsg = { t: 'bootstrap-init'; userInit: string | null; userInitError?: string };
type SyncBootstrapReadyMsg = { t: 'bootstrap-ready'; stubs: [string, string][]; candidates: string[]; notesRoot: string | null };
type SyncPingMsg = { t: 'ping' | 'pong'; rid?: string };
type SyncErrorMsg = { t: 'error'; code: string; msg: string; rid?: string; buf?: string; seq?: number; [k: string]: unknown };
type SyncResultMsg = { t: 'result'; rid?: string; value?: unknown; error?: SyncCondition; msg?: string; out?: string };
type SyncOpenedMsg = { t: 'opened'; rid?: string; buf: string; ver: number; incarnation?: string; continues?: string };
type SyncSnapMsg = { t: 'snap'; rid?: string; buf: string; ver: number; text: string; meta: SyncMeta; more?: true };
type SyncChunkMsg = { t: 'chunk'; rid?: string; buf: string; text: string; more: boolean };
type SyncMetaMsg = { t: 'meta'; buf: string } & SyncMeta;
type SyncMovedMsg = { t: 'moved'; rid?: string; buf: string; to: string };
type SyncKilledMsg = { t: 'killed'; buf: string };
type SyncAckMsg = { t: 'ack'; buf: string; seq: number | null; ver: number; h?: number };
type SyncEditsMsg = { t: 'edits'; buf: string; ver: number; ops: EdOTOp[]; by: SyncBy; undo?: SyncUndo; h?: number; guarded?: true };
type SyncSelMsg = { t: 'sel'; buf: string; by: SyncBy; ranges: unknown[] };
type SyncEchoMsg = { t: 'msg'; text: string; level: string; frame?: number };
type StepReceipt = { rid: string; stop: string; kind?: 'condition' | 'saved' | 'inspector' | 'threads' };
type SyncDisplayMsg = { t: 'display'; buf: string; how: string; point?: number; rid?: string;
  debugger?: 'condition' | 'saved' | 'step' | StepReceipt };
type SyncImageMsg = { t: 'image'; gen: number; forms: string[] };
type SyncVarMsg = { t: 'var'; name: string; value: unknown };
type SyncAskMsg = { t: 'ask'; rid: string; kind: string; prompt: string; init?: unknown; table?: unknown; preview?: unknown };
type SyncSchemeOutputMsg = { t: 'scheme-output'; rid: string; text: string };
type SyncSchemeStopMsg = { t: 'scheme-stop'; rid?: string; loc: EdSchemeLocation | null; buf: string; stopped: boolean; stop?: string };
type SyncSourceMsg = { t: 'scheme-source'; loc: EdSchemeLocation; checked?: true; frame?: number }
  | { t: 'scheme-definition'; loc: EdSchemeLocation };
type SyncInlineMsg = { t: 'ai.inline'; phase: 'open'; ticket: string; buf: string; point: number; ver: number; rid: string | null }
  | { t: 'ai.inline'; phase: 'item'; ticket: string; id: string; text: string; final: boolean }
  | { t: 'ai.inline'; phase: 'clear'; ticket: string };
type SyncAiProcMsg = { t: 'ai.proc'; id: string; phase: 'launch' | 'close' | 'eof' | 'read' }
  | { t: 'ai.proc'; id: string; phase: 'write'; text: string };
type SyncServerMsg = SyncWelcomeMsg | SyncBootstrapInitMsg | SyncBootstrapReadyMsg | SyncPingMsg | SyncErrorMsg | SyncResultMsg | SyncOpenedMsg | SyncSnapMsg | SyncChunkMsg | SyncMetaMsg | SyncMovedMsg
  | SyncKilledMsg | SyncAckMsg | SyncEditsMsg | SyncSelMsg | SyncEchoMsg | SyncDisplayMsg | SyncImageMsg | SyncVarMsg | SyncAskMsg
  | SyncSchemeOutputMsg | SyncSchemeStopMsg | SyncSourceMsg | SyncInlineMsg | SyncAiProcMsg
  | { t: 'editor-jobs'; rows: EdJobWire[]; retired?: EdJobWire[] };
/* a message to edwind */
type SyncOut = { t: string; [k: string]: unknown };
/* the answer to a call, save or revert: the result frame without t and rid */
type SyncReply = { value?: unknown; error?: SyncCondition; msg?: string; out?: string };
type SyncLiveEval = { rid: string; evaluation: { source?: Omit<EdSchemeLocation, 'binding'> & { token?: number }; step?: boolean; repl?: true }; output?: (text: string) => void };
type TangleLease = (plan?: { source?: unknown; incarnation?: unknown; ver?: unknown }) => boolean;
type SyncCall = { resolve: (r: SyncReply) => void; frame: EdFrame | null; frameId?: number; at: number; rid: string; live?: SyncLiveEval; inlineEpoch?: number;
  tangle?: TangleLease; lifecycleOrigin?: () => boolean };
/* an undo group (R6.15), a batch queued and in flight, and a sequenced batch of b.hist */
type SyncUndo = { g: string | number; of?: string | number; ofCid?: string | null; re?: string | number };
type SyncBatch = { ops: EdOTOp[]; undo: SyncUndo; units?: number };
type SyncInflight = SyncBatch & { seq: number; base: number };
type SyncHist = { ver: number; ops: EdOTOp[]; cid: string | null; undo?: SyncUndo; by?: SyncBy };
type SyncHistItem = Pick<SyncHist, 'ops' | 'cid' | 'undo' | 'by'>;
type SyncSnap = { rid?: string; ver: number; text: string; meta: SyncMeta };
/* a timer handle: a number, or Node's Timeout */
type SyncTimer = number & { unref?: () => void };
type SyncAsk = { rid: string; kind: string; prompt: string; init: unknown; table: string[] | null; frame: EdFrame | null; preview?: string; launch?: FrameAiProcess };
type SyncCtx = { point?: number; mark?: number; buffer?: string | number; ver?: number; prefix?: SchemeValue };
type SyncCallOpts = { cmd?: string; form?: string; args?: unknown[]; buf?: string | EdBuffer | null; ctx?: unknown; frame?: EdFrame | null; rid?: string; tangle?: TangleLease; cancel?: EdPromptCancel };
type SyncPending = { buf: string; sver: number; incarnation?: string; sverText: string; seq: number; inflight: SyncInflight | null; queue: SyncBatch[]; begun?: SharedGroup['key'] };
type SyncTransfer = { buffers: SyncPending[]; writer: string; resume: string; guardHigh: number; groups: number };
type SyncListener = (...args: unknown[]) => unknown;
/* a replica's protocol state (b.sync) */
/* ONE cursor: undo goes back to it as in a buffer of one's own (Ed.undoPoint), and redo goes to the first character that changes. */
type SharedCursors = { before: EdCursorSnapshot; after: EdCursorSnapshot; ver: number; one?: boolean };
/* A group's first sequenced version is unknown until its first ack. */
type SharedGroup = { key: string | number; from: number | null; cursors?: SharedCursors; epoch?: number }; // historyEpoch when it was begun
type SharedEdge = { group: SharedGroup | null; inverse: SharedGroup | null };
const sharedTree = () => new EdUndoTree<SharedEdge>({ group: null, inverse: null }, e => {
  e.group = e.inverse = null;
}, 10_500);
type OpenWaiter = PromiseWithResolvers<SyncBuffer> & { buffer: SyncBuffer };
interface SyncBufState extends EdBufferSync {
  tree: UndoTree<SharedEdge>;
  histUnits: number;
  /* Includes groups with an acknowledged start but a pending continuation. */
  pendingGroups: Map<SharedGroup['key'], SharedGroup>;
  begun?: SharedGroup['key']; // restorePendingGroups
  /* The undo or redo being applied: its edits, how many of them were made, and whether anything was changed. */
  pendingUndo?: { tag: SyncUndo; ops: EdOTOp[]; made: number; parts: { ops: EdOTOp[]; asked: boolean }[] } | null;
  /* Acks only move a batch from pending to sequenced; these changes can invalidate a checkout. */
  historyEpoch: number;
  stopped?: { at: UndoNode<SharedEdge>; ver: number; undo: boolean; plain: ReturnType<typeof plainSteps> }; // a walk, by C-g
  /* The visible version tracked by snap, local OT and sequenced edits, not by arbitrary text writers. */
  replicaVer?: number;
  awaitingSnap?: boolean;
  untrackedLocal?: boolean;
  setAside?: string; // the buffer with the edits that were set aside last
  incarnation?: string;
  openedOn?: EdTransport;
  guarded?: GuardRequest;
  /* Guarded edits that are waited for no longer but may still come, and the undo state each was sent from. */
  late: { guard: GuardRequest; after: UndoNode<SharedEdge> }[];
  create: boolean;
  boundedBytes?: number;
  expectedOpen?: string;
  waiters: OpenWaiter[];
  abandonedOpen?: boolean;
  queuedEditsSent?: PromiseWithResolvers<boolean | 'timeout'> & { timer: SyncTimer };
  anchorsServer: SyncAnchor[];
  anchorsVer?: number;
  faces?: EdTextSpan[];
  facesVer?: number;
  futureFaces?: { ver: number; spans: EdTextSpan[] };
  lastSel: string | null;
  selTimer: SyncTimer | null;
  snap?: SyncSnap | null;
  /* the undo group of the command making a change (groupFor) */
  g?: number;
  gCmd?: number;
  gRun?: number;
  gSession?: boolean;
  gWasSelf?: boolean;
  gWindow?: number;
}
/* a buffer edwind shares */
interface SyncBuffer extends EdBuffer {
  id: string;
  shared: boolean;
  sver: number;
  inflight: SyncInflight | null;
  queue: SyncBatch[];
  hist: SyncHist[];
  presence: EdPresence[];
  sync: SyncBufState;
  meta: EdBufferMeta;
}
type SyncClient = {
  state: string;
  started: boolean;
  ready: boolean;
  cid: string | null;
  device: string | null;
  transport: (() => EdTransport) | null;
  sock: EdTransport | null;
  sockOpen?: boolean;
  epoch: string | null;
  boot: string | null;
  gen: number;
  welcome: SyncWelcomeMsg | null;
  epochChanged: boolean;
  buffers: Map<string, SyncBuffer>;
  calls: Map<string, SyncCall>;
  liveRid: string | null;
  stopped: { rid: string; buf: string; stop?: string } | null;
  listeners: Map<string, SyncListener[]>;
  ridN: number;
  backoff: number;
  reconnectTimer: SyncTimer | null;
  closing: boolean;
  asks: SyncAsk[];
  activeAsk: { rid: string; cancel: EdPromptCancel } | null;
  askPending: boolean;
  startP?: Promise<SyncWelcomeMsg>;
  firstWelcome?: ((m: SyncWelcomeMsg) => void) | null;
  rejectWelcome?: (e: Error) => void;
  /* the buffer this file is changing, so hooks.applied ignores it */
  applying?: EdBuffer | null;
  booted?: boolean;
  on(ev: string, fn: SyncListener): () => void;
  emit(ev: string, ...args: unknown[]): boolean;
};
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, OT = globalThis.EdOT;
const { intern, NIL, signal, listOf, truthy, Sym } = L;
const host = Ed.host;
const editorFrames = new Map<EdFrame | null, number>();
let frameSequence = 0;

const HASH_EVERY = 50;        // R7.14: ack and edits carry h at these versions
const SEL_MS = 50;            // sel at most 20 a second
const BACKOFF_MIN = 250, BACKOFF_MAX = 8000;   // R7.19 shutting_down
const AGENT_FADE_MS = 5000;   // R9.13

function randomHex(n: number) {
  const c = globalThis.crypto;
  if (c && c.getRandomValues) { const a = new Uint8Array(n / 2); c.getRandomValues(a); return Array.from(a, x => x.toString(16).padStart(2, '0')).join(''); }
  let s = ''; while (s.length < n) s += Math.floor(Math.random() * 16).toString(16); return s;
}
const basename = (id: string) => { const s = id.startsWith('name:') ? id.slice(5) : id; const i = s.lastIndexOf('/'); return i >= 0 ? s.slice(i + 1) : s; };
const timeTag = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
/* JSON from the server as a Scheme value (var, R4.18): arrays are lists, objects hash tables, integers exact. */
function fromJSON(j: unknown): SchemeValue {
  if (j === null || j === undefined) return false;
  if (Array.isArray(j)) return listOf(j.map(fromJSON));
  if (typeof j === 'object') { const m = new Map<SchemeValue, SchemeValue>(); for (const [k, v] of Object.entries(j)) m.set(k, fromJSON(v)); return m; }
  if (typeof j === 'number' && Number.isInteger(j)) return BigInt(j);
  return j as SchemeValue;
}
/* A writer's key, label and colour (R9.13). */
const writerKey = (by: SyncBy | null | undefined) => (by ? (by.cid ? 'c:' + by.cid : by.device ? 'd:' + by.device : 'k:' + by.kind) : 'k:?');
function writerLabel(by: SyncBy | null | undefined) {
  if (!by) return '?';
  if (by.kind === 'agent') return by.agent || 'agent';
  if (by.kind === 'cli') return by.session || by.device || 'cli';
  if (by.kind === 'disk') return 'disk';
  if (by.kind === 'server') return by.thread || 'server';
  return by.device || by.kind;
}
function writerColor(key: string) { let h = 0; for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0; return `hsl(${h % 360} 65% 45%)`; }
const originOf = (by: SyncBy | null | undefined) => (by && by.kind === 'disk' ? 'disk' : by && by.kind === 'server' ? 'server' : by && by.kind === 'agent' ? 'agent' : 'remote');

/* ---------- the client ---------- */
const sync: SyncClient = {
  state: 'offline', started: false, ready: false, cid: null, device: null, transport: null, sock: null,
  epoch: null, boot: null, gen: 0, welcome: null, epochChanged: false,
  buffers: new Map(), calls: new Map(), liveRid: null, stopped: null, listeners: new Map(),
  ridN: 0, backoff: BACKOFF_MIN, reconnectTimer: null, closing: false, asks: [], activeAsk: null, askPending: false,
  on(ev, fn) { let l = this.listeners.get(ev); if (!l) this.listeners.set(ev, l = []); l.push(fn); return () => { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); }; },
  emit(ev, ...args) { const l = this.listeners.get(ev); let handled = false; if (l) for (const fn of l.slice()) { try { if (fn(...args) === true) handled = true; } catch (e) { console.error(e); } } return handled; },
};
let bootstrap: (PromiseWithResolvers<void> & { deferScratchMode: boolean }) | undefined;
let initApplied = false;
const newRid = () => 'f' + (++sync.ridN);
// Independent of replica objects: closing, reopening or moving a source cannot recycle a live writer's seq.
let ordinarySeq = 0;
function nextSeq() {
  if (ordinarySeq === Number.MAX_SAFE_INTEGER) throw new Error('ordinary edit sequence exhausted');
  return ++ordinarySeq;
}
const guardedRequests = new Map<string, GuardRequest>();
let clientLabel: string, resumeCredential: string | undefined, guardHigh = 0;
function setState(s: string) { if (sync.state === s) return; sync.state = s; sync.emit('state', s); statusChanged(); }
function statusChanged() { for (const f of E.frames) Ed.frameEvent('status', f); Ed.scheduleRender(); }
function send(obj: SyncOut | string) {
  const s = sync.sock;
  if (!s || !sync.sockOpen) return false;
  const state = s.readyState;
  if (state !== undefined && state !== 1) return false;
  try { s.send!(typeof obj === 'string' ? obj : JSON.stringify(obj)); return true; } catch (e) { return false; }
}
function editLineFits(line: string) {
  // JSON.stringify already escaped control characters and lone surrogates.
  // Only count UTF-8 explicitly when the cheap UTF-16 bounds straddle the cap.
  if (line.length >= OT.editWireBytes) return false;
  if (3 * line.length + 1 <= OT.editWireBytes) return true;
  let bytes = 1; // NDJSON newline added by the transport
  for (let i = 0; i < line.length; i++) {
    const cp = line.codePointAt(i)!;
    bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes > OT.editWireBytes) return false;
    if (cp > 0xffff) i++;
  }
  return true;
}
const jobPeer: EdJobPeer = {
  buffer: id => sync.buffers.get(id),
  async request(action, id) {
    const r = await call({ cmd: `editor-job-${action}`, args: [id] });
    if (r.error) return L.signal('user-error', r.error.report);
    return r.value;
  },
};

function start({ transport, device, cid }: { transport?: () => EdTransport; device?: string; cid?: string } = {}) {
  if (sync.started) return sync.startP;
  if (typeof transport !== 'function') throw new Error('Ed.sync.start needs a transport factory');
  sync.started = true; sync.transport = transport;
  clientLabel = cid || randomHex(32); sync.device = device || 'frame:' + clientLabel.slice(0, 8);
  const { promise, resolve, reject } = Promise.withResolvers<SyncWelcomeMsg>();
  sync.startP = promise; sync.firstWelcome = resolve; sync.rejectWelcome = reject;
  connect();
  return sync.startP;
}
function connect() {
  if (sync.closing || sync.epochChanged) return;
  sync.reconnectTimer = null;
  setState('connecting');
  let s: EdTransport;
  try { s = sync.transport!(); } catch (e) { scheduleReconnect(); return; }
  sync.sock = s; sync.sockOpen = false;
  s.onopen = () => {
    if (sync.sock !== s) return;
    editorFrames.clear();
    sync.sockOpen = true;
    send({ t: 'hello', proto: 1, cid: clientLabel, kind: 'frame', device: sync.device,
      ...(resumeCredential ? { writer: sync.cid, resume: resumeCredential } : {}),
      caps: { writerIdentity: true, boundedOpen: true, editorJobs: true, guardedEdit: true, reviewedSave: true, reviewedRevert: true, saveAs: true,
      tangleReview: true, lifecycleReview: true, historyReadCancel: true, historyRestoreCancel: true, boundDebugger: true,
      ...(aiProcessAvailable() ? { aiProcess: true } : {}), ...(bootstrap ? { bootstrap: { epoch: sync.epoch, gen: sync.gen } } : {}) } });
  };
  s.onmessage = ev => { if (sync.sock === s) onLine(typeof ev === 'string' ? ev : ev.data); };
  s.onclose = () => onClose(s);
  s.onerror = () => { /* onclose follows */ };
}
function onClose(s: EdTransport) {
  if (sync.sock !== s) return;
  sync.sock = null; sync.sockOpen = false;
  clearThreadPage();
  dropAiProcesses();
  setState('offline');
  dropInline(false); clearInlineTimer();
  Ed.jobs.disconnectPeer(jobPeer);
  for (const c of sync.calls.values()) settleCall(c, { error: { condition: 'disconnected', report: 'the connection to edwind closed' } });
  for (const b of sync.buffers.values()) {
    const guard = b.sync.guarded;
    if (guard) guard.reconcile = true;
    backtraces.delete(b);
    b.sync.openedOn = undefined;
    // Faces aren't in the journal. A resumed connection (even to a restarted
    // daemon with the same text) installs only its own current projection.
    b.sync.faces = b.sync.futureFaces = b.sync.facesVer = undefined;
    if (b.serverFaces) { b.serverFaces = undefined; b.textFaceTick = (b.textFaceTick ?? 0) + 1; }
    finishQueuedEdits(b, false);
    if (b.sync.abandonedOpen) closeBuffer(b);
    else if (b.sync.boundedBytes !== undefined) failOpen(b, new Error('edwind disconnected during layout restore'));
    else b.sync.opening = null;
  }
  scheduleReconnect();
}
function scheduleReconnect() {
  if (sync.closing || sync.epochChanged || sync.reconnectTimer) return;
  const wait = sync.backoff; sync.backoff = Math.min(BACKOFF_MAX, sync.backoff * 2);
  sync.reconnectTimer = setTimeout(connect, wait);
  if (sync.reconnectTimer.unref) sync.reconnectTimer.unref();
}
function close() {
  sync.closing = true; if (sync.reconnectTimer) clearTimeout(sync.reconnectTimer);
  for (const guard of guardedRequests.values()) unknownGuard(guard, 'the connection closed');
  dropAiProcesses();
  if (sync.sock) { try { sync.sock.close!(); } catch (e) { /* closing */ } }
}
function failBootstrap(message: string) {
  const error = new Error(message);
  sync.rejectWelcome?.(error); sync.rejectWelcome = undefined;
  bootstrap?.reject(error);
  bootstrap = undefined;
  close();
  sync.sock = null; sync.sockOpen = false;
  setState('offline');
}

/* ---------- messages from edwind ---------- */
function onLine(text: string) {
  if (sync.epochChanged) return;
  let msg: { t?: unknown } | null; try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg.t !== 'string') return;
  const frame = msg as SyncServerMsg;
  try { dispatch(frame); } catch (e) {
    console.error('sync', msg.t, e);
    if (frame.t === 'edits' || frame.t === 'ack') {
      const b = bufOf(frame);
      if (b) divergence(b, 'the sequenced edit could not be installed');
    }
  }
  H.syncBufferState?.(frame);
}
function dispatch(msg: SyncServerMsg) {
  switch (msg.t) {
    case 'welcome': return onWelcome(msg);
    case 'bootstrap-init': return applyUserInit(msg);
    case 'bootstrap-ready': return finishBootstrap(msg);
    case 'ping': return void send({ t: 'pong', rid: msg.rid });
    case 'pong': return;
    case 'error': return onError(msg);
    case 'snap': return onSnap(msg);
    case 'chunk': return onChunk(msg);
    case 'edits': return onEdits(msg);
    case 'ack': return onAck(msg);
    case 'opened': return onOpened(msg);
    case 'sel': return onSel(msg);
    case 'meta': return onMeta(msg);
    case 'moved': return onMoved(msg);
    case 'killed': return onKilled(msg);
    case 'result': return onResult(msg);
    case 'scheme-output': return sync.calls.get(msg.rid)?.live?.output?.(msg.text);
    case 'scheme-stop': return onSchemeStop(msg);
    case 'scheme-definition': return void globalThis.EdSchemeDev?.visitDefinition(msg.loc).catch(e => Ed.message(Ed.errorText(e)));
    case 'scheme-source': {
      const source = msg.checked === true ? receivedSource(msg.loc) : null;
      const frame = E.frame;
      if (msg.frame !== undefined && msg.frame !== editorFrames.get(frame)) return;
      return void globalThis.EdSchemeDev?.visitDebugSource(source).catch(e => Ed.withFrame(frame, () => Ed.message(Ed.errorText(e))));
    }
    case 'ai.inline': return onInline(msg);
    case 'ai.proc': return onAiProc(msg);
    case 'ask': return onAsk(msg);
    case 'msg': {
      if (msg.frame === undefined) Ed.message(String(msg.text));
      else {
        for (const [frame, id] of editorFrames) if (id === msg.frame) {
          if (frame) Ed.withFrame(frame, () => Ed.message(String(msg.text)));
          else if (!E.frame) Ed.message(String(msg.text));
          break;
        }
      }
      Ed.scheduleRender();
      return;
    }
    case 'var': try { L.set(String(msg.name), fromJSON(msg.value)); } catch (e) { Ed.message(`var ${msg.name}: ${Ed.errorText(e)}`); } return;
    case 'image': return onImage(msg);
    case 'display': return onDisplay(msg);
    case 'editor-jobs':
      if (sync.welcome?.caps.editorJobs && Array.isArray(msg.rows))
        Ed.jobs.syncPeer(msg.rows, jobPeer, Array.isArray(msg.retired) ? msg.retired : undefined);
      return;
    default: return;   // R7.4
  }
}
function onWelcome(msg: SyncWelcomeMsg) {
  const resume = msg.resume;
  delete msg.resume; // The welcome is observable by editor hooks; only the transport retains this proof.
  sync.emit('welcome');
  if (bootstrap && msg.caps.bootstrap !== true) {
    failBootstrap('This edwind does not support frame bootstrap. Upgrade edwind to match this frame.');
    return;
  }
  if (!msg.writer || !resume || (resumeCredential && (sync.cid !== msg.writer || resumeCredential !== resume))) {
    refuseWriter('This edwind did not establish the authenticated writer. Reopen the frame with a matching edwind.');
    return;
  }
  sync.cid = msg.writer; resumeCredential = resume;
  const previousAgent = sync.welcome?.caps.agentHub;
  sync.welcome = msg;
  if (sync.epoch && (msg.imageEpoch !== sync.epoch || previousAgent?.steer !== msg.caps.agentHub?.steer)) {
    /* Either the image or the installed command surface changed; start a fresh frame runtime. */
    sync.epochChanged = true; dropAiProcesses(true); sync.emit('epoch', { epoch: msg.imageEpoch, was: sync.epoch });
    for (const guard of guardedRequests.values()) unknownGuard(guard, 'the frame must reload');
    if (bootstrap) failBootstrap('The edwind image or command surface changed during frame attach. Reopen the frame.');
    return;
  }
  const first = !sync.boot;
  sync.epoch = msg.imageEpoch; sync.boot = msg.boot; sync.backoff = BACKOFF_MIN;
  setState('online');
  for (const b of sync.buffers.values()) sendOpen(b);
  if (msg.caps.editorJobs === true) send({ t: 'editor-jobs-subscribe' });
  if (!first && !bootstrap) imageQuery(sync.gen).catch(() => {});
  if (sync.firstWelcome) { const r = sync.firstWelcome; sync.firstWelcome = null; sync.rejectWelcome = undefined; r(msg); }
}
function sendOpen(b: SyncBuffer, opts: { snap?: boolean } = {}) {
  const s = b.sync, rid = newRid();
  if (s.boundedBytes !== undefined && sync.welcome?.caps.boundedOpen !== true) {
    failOpen(b, new Error('edwind does not support bounded layout opens'));
    return;
  }
  const m: { t: 'open'; rid: string; buf: string; since?: number; incarnation?: string; h?: number; create?: boolean; boundedBytes?: number; expectedOpen?: string } =
    { t: 'open', rid, buf: b.id, expectedOpen: s.expectedOpen };
  const guarded = sync.welcome?.caps.guardedEdit === true;
  if (!opts.snap && !s.awaitingSnap && s.replicaVer === b.ver && b.sver >= 0 && (!guarded || s.incarnation)) {
    m.since = b.sver;
    if (guarded) { m.incarnation = s.incarnation; m.h = OT.hash(s.sverText); }
  }
  if (s.create) m.create = true;
  if (s.boundedBytes !== undefined) m.boundedBytes = s.boundedBytes;
  s.opening = rid; s.snap = null;
  s.historyEpoch++;
  s.awaitingSnap = m.since === undefined;
  if (s.awaitingSnap) Ed.releaseExcerpt(b);
  if (s.guarded) s.guarded.reconcile = true;
  send(m);
  return rid;
}
function bufOf(msg: { buf: string }) { return sync.buffers.get(msg.buf) || null; }

/* ---------- open, snap, opened ---------- */
function open(id: string, { create, boundedBytes, register, incarnation }: { create?: boolean; boundedBytes?: number; register?: EdRegisterCancel; incarnation?: string } = {}): Promise<SyncBuffer> {
  if (typeof id !== 'string' || !id) return Promise.reject(new Error('Ed.sync.open needs a buffer id'));
  if (!id.startsWith('name:') && /[\uD800-\uDFFF]/u.test(id)) return Promise.reject(new Error('edwind cannot address this non-UTF-8 path'));
  let b = sync.buffers.get(id);
  if (b && incarnation !== undefined && (b.sync.incarnation !== incarnation || b.sver < 0))
    return Promise.reject(new Error('Listed buffer changed before opening'));
  if (b) return b.sync.opening || b.sver < 0 ? openPromise(b, register) : Promise.resolve(b);
  if (boundedBytes !== undefined && sync.welcome?.caps.boundedOpen !== true) return Promise.reject(new Error('edwind does not support bounded layout opens'));
  b = Ed.newFileBuffer(basename(id)) as SyncBuffer;
  b.id = id; b.shared = true; b.file = id; b.sver = -1; b.inflight = null; b.queue = []; b.hist = []; b.presence = [];
  b.meta = { file: null, mode: b.mode, modified: false, readOnly: false, saved: 0, diskChanged: null, eol: 'lf', anchors: [], locals: {} };
  b.readOnly = true;   // until the snapshot
  b.sync = { sverText: '', tree: sharedTree(), histUnits: 0, pendingGroups: new Map(), late: [], historyEpoch: 0, create: !!create, boundedBytes, expectedOpen: incarnation, opening: null, waiters: [], anchorsServer: [], lastSel: null, selTimer: null };
  Ed.registerBuffer(b); sync.buffers.set(id, b);
  if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
  const p = openPromise(b, register);
  if (sync.state === 'online') sendOpen(b);
  return p;
}
function openPromise(b: SyncBuffer, register?: EdRegisterCancel) {
  const waiter = { ...Promise.withResolvers<SyncBuffer>(), buffer: b };
  b.sync.abandonedOpen = false;
  b.sync.waiters.push(waiter);
  register?.(() => {
    const replica = waiter.buffer, s = replica.sync, at = s.waiters.indexOf(waiter);
    if (at < 0) return;
    s.waiters.splice(at, 1);
    waiter.reject(new Error('Open cancelled'));
    if (s.waiters.length) return;
    // Edwind may still be finishing this open. Close after its reply, not before it subscribes.
    if (s.opening) s.abandonedOpen = true;
    else if (replica.sver < 0) closeBuffer(replica);
  });
  return waiter.promise;
}
function settleOpen(b: SyncBuffer, err?: Error) { const ws = b.sync.waiters.splice(0); for (const w of ws) (err ? w.reject(err) : w.resolve(b)); }
function failOpen(b: SyncBuffer, error: Error) {
  offlineCopy(b, 'gone', error.message);
  b.sync.opening = null;
  finishQueuedEdits(b, false);
  sync.buffers.delete(b.id);
  b.shared = false;
  if (b.sync.guarded) unknownGuard(b.sync.guarded, 'the source could not be reopened');
  Ed.unregisterBuffer(b);
  Ed.releaseBufferReferences(b);
  settleOpen(b, error);
}
// The daemon already retired this subscription. Never run a user-overridable
// command or let a draft kept by a kill hook become a visit of a local namesake.
function retireReplica(b: SyncBuffer) {
  if (!Ed.bufferLive(b)) return;
  b.file = null; // No lifecycle hook may route this retired daemon identity to a local namesake.
  try { Ed.closeServerBuffer(b); }
  catch (e) { Ed.reportError(e); }
  Ed.scheduleRender();
}
/* Ed.sync.close(buf): the subscription ends and the replica goes with it at once (close has no answer to wait
   for): kill-buffer moves every window showing it, in any frame, to another buffer first, so closed replicas do
   not pile up in the buffer list. An open still on its way is settled with an error. */
function closeBuffer(id: string | SyncBuffer) {
  const b = typeof id === 'string' ? sync.buffers.get(id) : id;
  if (!b || sync.buffers.get(b.id) !== b) return;
  finishQueuedEdits(b, false);
  send({ t: 'close', buf: b.id });
  sync.buffers.delete(b.id); b.shared = false;
  if (b.sync.guarded) unknownGuard(b.sync.guarded, 'the source was closed');
  if (b.sync && b.sync.opening) { b.sync.opening = null; settleOpen(b, Object.assign(new Error(`${b.id}: closed`), { code: 'closed' })); }
  retireReplica(b);
  H.syncBufferState?.({ t: 'closed', buf: b.id });
}
function onSnap(msg: SyncSnapMsg) {
  const b = bufOf(msg); if (!b) return;
  const s = b.sync;
  if (s.opening !== msg.rid) return;
  s.awaitingSnap = true;
  s.snap = { rid: msg.rid, ver: msg.ver, text: msg.text, meta: msg.meta };
  if (!msg.more) finishSnap(b);
}
function onChunk(msg: SyncChunkMsg) {
  const b = bufOf(msg); if (!b?.sync.snap || b.sync.snap.rid !== msg.rid) return;
  b.sync.snap.text += msg.text;
  if (!msg.more) finishSnap(b);
}
/* An incarnation is JOURNAL.OBJECT: a restarted edwind changes only the second part. */
const journalOf = (incarnation?: string) => incarnation?.split('.')[0];
function finishSnap(b: SyncBuffer) {
  const s = b.sync, snap = s.snap!, sameJournal = journalOf(s.incarnation) === journalOf(snap.meta?.incarnation); s.snap = null;
  Ed.releaseExcerpt(b); // Equal bytes still cannot identify an occurrence across missing history.
  s.incarnation = snap.meta?.incarnation;
  // A full snapshot can replace the source but cannot prove who edited it.
  if (s.guarded) s.guarded.deferred = undefined;
  s.faces = undefined; s.futureFaces = undefined; s.facesVer = undefined;
  const begun = begunGroup(b);
  s.tree = sharedTree(); s.histUnits = 0; s.g = undefined;
  s.pendingGroups.clear();
  if (s.replicaVer === b.ver && (b.inflight || b.queue.length) && sameJournal && snap.ver === b.sver && snap.text === String(s.sverText)) {
    /* The version we have: our pending batches still apply and are resent after opened (R7.16). In another journal, or
       with versions we have not seen, equal text does not prove that the batch in flight was never applied. */
    s.awaitingSnap = false;
    b.hist = [];
    restorePendingGroups(b, begun);
    s.anchorsServer = []; applyMeta(b, snap.meta || {}, snap.ver);
    statusChanged();
    return;
  }
  /* A snapshot replaces the replica: edits the server never acknowledged are kept aside (R7.14, R7.18). */
  offlineCopy(b, 'snapshot', 'the server sent a fresh copy');
  discardPending(b); b.hist = [];
  const first = b.sver < 0;
  s.replicaVer = undefined;
  installFileFormat(b, snap.meta?.fileFormat);
  try { installReplicaText(b, snap.text); }
  catch (e) {
    send({ t: 'close', buf: b.id });
    failOpen(b, new Error(`${b.name}: could not install edwind's snapshot: ${Ed.errorText(e)}`));
    return;
  }
  b.pt = first ? 0 : Math.min(b.pt, b.rope.length);
  if (first) for (const w of Ed.allWindows()) if (w.buffer === b) { w.pt = 0; w.start = 0; }
  s.sverText = snap.text; b.sver = snap.ver;
  s.awaitingSnap = false;
  s.anchorsServer = []; s.anchorsVer = snap.ver;
  applyMeta(b, snap.meta || {}, snap.ver);
  b.readOnly = !!(snap.meta && snap.meta.readOnly);
  statusChanged();
}
/* Install one authoritative text, proving the visible revision before it can be used as an OT base. */
function installReplicaText(b: SyncBuffer, text: string) {
  const was = E.inhibitModHooks, applying = sync.applying;
  E.inhibitModHooks = true; sync.applying = b;
  try {
    replaceText(b, text);
    if (b.rope.toString() !== text) throw new Error('snapshot installation changed its text');
    b.sync.replicaVer = b.ver;
  } finally { E.inhibitModHooks = was; sync.applying = applying; }
}
/* Replace the differing middle as one remote change so markers track the installation. */
function replaceText(b: EdBuffer, text: string) {
  const old = b.rope.toString();
  if (old === text) return;
  const n = Math.min(old.length, text.length);
  let pre = 0; while (pre < n && old.charCodeAt(pre) === text.charCodeAt(pre)) pre++;
  let suf = 0; while (suf < n - pre && old.charCodeAt(old.length - 1 - suf) === text.charCodeAt(text.length - 1 - suf)) suf++;
  if (OT.splitsPair(text, pre) || OT.splitsPair(old, pre)) pre--;
  if (OT.splitsPair(text, text.length - suf) || OT.splitsPair(old, old.length - suf)) suf--;
  Ed.applyOps(b, [[pre, old.slice(pre, old.length - suf), text.slice(pre, text.length - suf)]], 'remote', text);
}
function onOpened(msg: SyncOpenedMsg) {
  const b = bufOf(msg); if (!b) return;
  const s = b.sync;
  if (!s.opening || s.opening !== msg.rid) return;
  if (s.abandonedOpen) { closeBuffer(b); return; }
  if (s.awaitingSnap || s.replicaVer !== b.ver || b.sver !== msg.ver ||
      (sync.welcome?.caps.guardedEdit === true && (!msg.incarnation || s.incarnation !== (msg.continues ?? msg.incarnation)))) {
    sendOpen(b, { snap: true });
    return;
  }
  const known = msg.continues ?? msg.incarnation;
  s.incarnation = msg.incarnation;
  s.openedOn = sync.sock ?? undefined;
  s.owner = sync.sock?.owner;
  s.opening = null;
  s.expectedOpen = undefined;
  // Once safely opened, the replica reconnects like any other live buffer.
  s.boundedBytes = undefined;
  s.late = s.late.filter(({ guard }) => b.sver <= guard.base); // Until then it may still wait in edwind for a held source.
  if (b.inflight) sendEdit(b);   // R7.16: resend the unacknowledged batch
  else sendNextQueued(b);
  if (s.guarded?.reconcile) {
    const guard = s.guarded;
    if (guard.installed && known === guard.incarnation && b.sver > guard.base) finishGuard(guard);
    else unknownGuard(guard, 'reopening the source did not confirm the edit');
  }
  settleOpen(b);
  statusChanged();
}

/* ---------- local edits (R7.12, R6.15) ---------- */
/* The undo group of the change a command is making in B: one per command, shared by an Evil insert
   session and by a run of self-inserts (R6.15). */
let groupCount = 0;   // of every shared buffer: one closed and opened again must not use its numbers twice
function groupFor(b: SyncBuffer) {
  const s = b.sync, self = intern('self-insert-command');
  if (s.gCmd === E.cmdSeq && s.g !== undefined) return s.g;
  const isSelf = Ed.inCommand && E.thisCommand === self;
  const inSession = !Ed.timerActive && !!(H.inSession && H.inSession(b));
  const w = E.sel, window = w?.buffer === b && (globalThis.EdCursors?.count(w) ?? 1) > 1 ? w.id : undefined;
  const selfRun = window === undefined && isSelf && E.lastCommand === self && s.gWasSelf && s.gRun! < 20;
  const cont = s.g !== undefined && s.gWindow === window && ((inSession && s.gSession) || selfRun);
  if (!cont) { s.g = ++groupCount; s.gRun = 0; } else s.gRun!++;
  s.gCmd = E.cmdSeq; s.gSession = inSession; s.gWasSelf = isSelf; s.gWindow = window;
  return s.g!;
}
const wireUndo = ({ g, of, re }: SyncUndo) => ({ g, of, re });
function sendEdit(b: SyncBuffer) {
  const f = b.inflight; if (!f) return;
  if (sync.state !== 'online' || b.sync.opening) return;
  const line = JSON.stringify({ t: 'edit', buf: b.id, base: f.base, seq: f.seq, ops: f.ops, undo: wireUndo(f.undo) });
  if (editLineFits(line)) { send(line); return; }
  // What others wrote in the middle of it cut it into very many edits since it was sent first. Edwind would end the
  // connection at such a line, each time again: it is answered here, once the command at work is over.
  setTimeout(() => {
    if (sync.state === 'online') onError({ t: 'error', buf: b.id, seq: f.seq, code: 'too_large', msg: 'the edit is too large to share' });
  }, 0);
}
function sendNextQueued(b: SyncBuffer) {
  const q = b.queue.shift();
  if (!q) return;
  const [ops = [], ...rest] = batchesOf(q.ops), { undo } = q; // what others wrote meanwhile can have made it larger
  b.queue.unshift(...rest.map(ops => ({ ops, undo, units: batchUnits(ops) })));
  b.inflight = { seq: nextSeq(), base: b.sver, ops, undo }; sendEdit(b);
}
function finishQueuedEdits(b: SyncBuffer, sent: boolean | 'timeout') {
  const waiting = b.sync.queuedEditsSent;
  if (!waiting) return;
  b.sync.queuedEditsSent = undefined;
  clearTimeout(waiting.timer);
  waiting.resolve(sent);
}
/* A command that makes very many edits, or a large one, is sent in more than one batch, all of its one undo group: a line
   for edwind has a limit (OT.editWireBytes), and a letter can take six bytes in it. */
const BATCH_OPS = 16384, BATCH_UNITS = 256 * 1024;
function* batchesOf(ops: EdOTOp[]): Generator<EdOTOp[]> {
  let batch: EdOTOp[] = [], units = 0;
  for (const op of ops) for (const part of partsOf(op)) {
    const more = part[1].length + part[2].length;
    if (batch.length && (batch.length >= BATCH_OPS || units + more > BATCH_UNITS)) { yield batch; batch = []; units = 0; }
    batch.push(part); units += 1 + more;
  }
  if (batch.length) yield batch;
}
/* OP, or if it is too large for one batch the same in parts: first the new text, before the old, so that what others write
   behind the old text meanwhile stays behind the new. */
function* partsOf(op: EdOTOp): Generator<EdOTOp> {
  let [pos, del, ins] = op;
  if (del.length + ins.length <= BATCH_UNITS) { yield op; return; }
  while (ins) { const n = OT.pieceEnd(ins, 0, BATCH_UNITS); yield [pos, '', ins.slice(0, n)]; pos += n; ins = ins.slice(n); }
  while (del) { const n = OT.pieceEnd(del, 0, BATCH_UNITS); yield [pos, del.slice(0, n), '']; del = del.slice(n); }
}
function local(b: SyncBuffer, ops: EdOTOp[], undo: SyncUndo | null | undefined) {
  const s = b.sync;
  const u = undo || { g: inlineInsertion === b ? ++groupCount : groupFor(b) };
  if (inlineInsertion === b) s.g = undefined;
  if (!undo) {
    const guard = s.guarded;
    if (guard && !guard.installed && b.sver === guard.base) {
      // These edits still go through OT immediately. Their undo nodes belong after the
      // guarded edge if it sequences, not before it just because they were optimistic.
      if (!s.pendingGroups.has(u.g)) (guard.deferred ??= []).push(pendingShared(b, u.g));
    } else recordShared(b, u.g);
  }
  for (const batch of batchesOf(ops)) enqueue(b, batch, u);
  for (const f of E.frames) if (f.sel && f.sel.buffer === b) Ed.frameEvent('status', f, b);
}
function enqueue(b: SyncBuffer, ops: EdOTOp[], u: SyncUndo) {
  const last = b.queue.at(-1);
  if (!b.inflight) { b.inflight = { seq: nextSeq(), base: b.sver, ops, undo: u }; sendEdit(b); }
  else {
    const units = batchUnits(ops);
    if (last && last.undo.g === u.g && last.undo.of === u.of && last.undo.re === u.re && last.ops.length < BATCH_OPS && last.units! + units < BATCH_UNITS) {
      for (const op of ops) last.ops.push(op);
      last.units! += units;
    } else b.queue.push({ ops, undo: u, units });
  }
}
H.applied = (b, ops, origin) => {
  inlineEdited(b, ops, origin);
  if (!sync.started || !b.shared || sync.applying === b) return;
  const replica = b as SyncBuffer, s = replica.sync;
  if (origin !== 'local' || s.replicaVer !== b.ver - ops.length) {
    if (origin === 'local') s.untrackedLocal = true;
    s.replicaVer = undefined;
    if (!s.awaitingSnap) divergence(replica, 'the replica changed outside its sequenced edits');
    return;
  }
  s.replicaVer = b.ver;
  const u = s.pendingUndo;
  if (!u) { local(replica, ops, null); return; }
  // What a change hook edits is part of the step, but none of the edits asked for.
  const asked = ops.every(([pos, del, ins], i) => { const op = u.ops[u.made + i]; return op && op[0] === pos && op[1] === del && op[2] === ins; });
  if (asked) u.made += ops.length;
  u.parts.push({ ops, asked });
};

/* ---------- remote batches and acks (R6.9) ---------- */
/* The acknowledged text is independent of the displayed rope: local batches on that rope can still be
   in flight. Keep the snap string until the first edit, then change a chunk instead of copying the whole
   document on every key. As with OT.apply, an invalid later op must leave the entire batch unapplied. */
function applyToShadow(text: EdText, ops: EdOTOp[]): EdText {
  if (!Array.isArray(ops)) throw new OT.OTError('bad_edit', 'ops is not an array');
  if (!ops.length) return text;
  const r = typeof text === 'string' ? new globalThis.Rope(text) : text;
  let i = 0;
  try {
    for (; i < ops.length; i++) {
      const op = ops[i]; OT.checkOp(r, op);
      r.splice(op[0], op[1].length, op[2]);
    }
  } catch (e) {
    while (i > 0) { const [p, del, ins] = ops[--i]; r.splice(p, ins.length, del); }
    throw e;
  }
  return r;
}
function onEdits(msg: SyncEditsMsg) {
  const b = bufOf(msg); if (!b || b.sver < 0) return;
  const s = b.sync;
  if (s.awaitingSnap) return;
  if (msg.ver <= b.sver) return;                       // already applied (a replay overlap)
  if (msg.ver !== b.sver + 1) { reopen(b, 'edits out of order'); return; }
  const guard = s.guarded;
  const confirms = (g: GuardRequest) => s.incarnation === g.incarnation && msg.ver === g.base + 1 &&
    msg.by?.cid === sync.cid && msg.undo?.g === g.tag.g;
  const ownGuard = guard && confirms(guard) ? guard : undefined, late = s.late.find(({ guard: g }) => confirms(g));
  const pending = !!(b.inflight || b.queue.length), visibleVer = b.ver, tracked = s.replicaVer === visibleVer;
  s.replicaVer = undefined; // Callbacks must not acquire an acknowledged base partway through installation.
  const matchingOps = !!ownGuard && sameGuardOps(ownGuard.ops, msg.ops);
  const delivery = ownGuard && matchingOps && !pending && tracked && !ownGuard.reconcile && !s.opening &&
    ownGuard.socket === sync.sock && ownGuard.visibleVer === visibleVer ? ownGuard.delivery : undefined;
  const raw = !!(msg.guarded || ownGuard) && !pending;
  let R = raw ? null : OT.fromOps(msg.ops, s.sverText.length);
  let base = applyToShadow(s.sverText, msg.ops);
  s.sverText = base; b.sver = msg.ver;
  s.historyEpoch++;
  if (b.inflight) b.inflight.base = b.sver;
  let batch: SyncBatch | undefined = b.inflight ?? b.queue[0];
  let i = b.inflight ? 0 : 1, previous: SharedGroup['key'] | undefined;
  let liveCursors: SharedCursors | undefined;
  while (batch) {
    const remote = R!;
    const next: SyncBatch | undefined = b.queue[i++];
    const key: SharedGroup['key'] = batch.undo.g;
    const group = s.pendingGroups.get(key), cursors = group?.cursors;
    // R is in the coordinates before this batch; Rp is in the coordinates after it.
    // Only a remote edit that sequences before a snapshot's boundary belongs in the
    // snapshot itself. Later edits will be applied to it by the undo history walk.
    if (cursors && group?.from === null && previous !== key) shiftPendingCursors(cursors.before, remote);
    const [Rp, Qp] = OT.transform(remote, OT.fromOps(batch.ops, remote.baseLen));
    batch.ops = OT.toOps(Qp, base); R = Rp; base = OT.applyOperation(String(base), Qp);
    if (cursors && next?.undo.g !== key) {
      shiftPendingCursors(cursors.after, R);
      if (!next && cursors.ver === b.ver) liveCursors = cursors;
    }
    previous = key; batch = next;
  }
  const own = !!(msg.by && msg.by.cid === sync.cid);
  const undo = msg.undo ?? (own ? { g: 'server-' + msg.ver } : undefined);
  pushHist(b, { ver: msg.ver, ops: msg.ops, cid: msg.by?.cid ?? null, undo, by: msg.by });
  if (ownGuard) applyGuardHistory(ownGuard, msg.ver);
  else if (late) recordLateGuard(b, late, msg.ver);
  else if (own && undo) recordShared(b, undo.g, msg.ver);
  if (guard) publishDeferredGroups(guard);
  for (const [pos, del, ins] of msg.ops) for (const a of s.anchorsServer) a.pos = OT.shiftMarker(a.pos, 'after', pos, del.length, ins.length);
  if (s.faces) shiftFaces(s.faces, msg.ops);
  const applied = raw ? msg.ops : OT.toOps(R!, b.rope);
  // Disk edits come from a snapshot diff, not from operations with known fence identity.
  if (msg.by?.kind === 'disk') Ed.releaseExcerpt(b);
  const wasApplying = sync.applying, wasInhibited = E.inhibitModHooks;
  sync.applying = b;
  if (msg.guarded || ownGuard) E.inhibitModHooks = true;
  let exact = false;
  let count: number;
  try {
    if (delivery && Ed.withOrigin(originOf(msg.by), () => delivery(ownGuard!.tag.g))) {
      count = 0; exact = true;
      let missingLog = false;
      for (const [pos, del, ins] of applied) if (del || ins) {
        const ver = visibleVer + ++count, entry = b.log[b.log.length - 1 - (b.ver - ver)];
        if (entry?.v !== ver) missingLog = true;
        else if (entry.pos !== pos || entry.del !== del || entry.ins !== ins) { exact = false; break; }
      }
      // The bounded log need not retain large splices. Only then compare whole texts.
      if (exact && missingLog) exact = b.text === String(base);
    } else if (msg.guarded || ownGuard) {
      // A peer (or a sender that left the view) gets the same publication
      // boundary as the mapped writer: no observer between replay splices.
      const origin = originOf(msg.by);
      Ed.checkSequencedOps(b, applied, origin);
      if (!tracked || b.ver !== visibleVer) { divergence(b, 'the replica changed before guarded delivery'); return; }
      count = Ed.installSequencedOps(b, applied, origin);
      exact = count >= 0 && b.rope.length === base.length;
      if (exact) Ed.notifySequencedOps(b, applied, origin);
    } else {
      const out = Ed.applyOps(b, applied, originOf(msg.by));
      count = out.length;
      exact = sameGuardOps(applied, out);
    }
  } finally {
    E.inhibitModHooks = wasInhibited; sync.applying = wasApplying;
  }
  if (!tracked || !exact || b.ver !== visibleVer + count || b.rope.length !== base.length) {
    divergence(b, 'the replica text does not match the sequenced edit'); return;
  }
  s.replicaVer = b.ver;
  if (liveCursors) liveCursors.ver = b.ver;
  if (msg.h !== undefined && OT.hash(s.sverText) !== msg.h) { divergence(b, 'the text hash differs'); return; }
  if (ownGuard) {
    if (!matchingOps) {
      divergence(b, 'the guarded edit did not install exactly');
      return;
    }
    ownGuard.installed = true;
    if (ownGuard.result && !ownGuard.reconcile) finishGuard(ownGuard);
  }
  touchPresence(b, msg.by);
  anchorsChanged(b);
}
function onAck(msg: SyncAckMsg) {
  const b = bufOf(msg); if (!b) return;
  const s = b.sync;
  if (s.awaitingSnap) return;
  if (!b.inflight || b.inflight.seq !== msg.seq) {
    if (msg.ver > b.sver) { divergence(b, 'the server replayed a batch of ours this replica never saw'); return; }   // a thread's edit made for us while we were away (replay sends it as an ack with no ops)
    return; // A duplicate from a resend or replay.
  }
  if (msg.ver !== b.sver + 1 || s.replicaVer !== b.ver) {
    divergence(b, 'the acknowledgment does not follow the current replica'); return;
  }
  if (s.guarded) publishDeferredGroups(s.guarded);
  const f = b.inflight;
  s.sverText = applyToShadow(s.sverText, f.ops); b.sver = msg.ver;
  const group = s.pendingGroups.get(f.undo.g);
  if (group) {
    group.from ??= msg.ver;
    if (b.queue[0]?.undo.g !== group.key) s.pendingGroups.delete(group.key);
  }
  pushHist(b, { ver: msg.ver, ops: f.ops, cid: sync.cid, undo: f.undo });
  for (const [pos, del, ins] of f.ops) for (const a of s.anchorsServer) a.pos = OT.shiftMarker(a.pos, 'after', pos, del.length, ins.length);
  if (s.faces) shiftFaces(s.faces, f.ops);
  b.inflight = null;
  if (msg.h !== undefined && OT.hash(s.sverText) !== msg.h) { divergence(b, 'the text hash differs'); return; }
  sendNextQueued(b);
  if (!b.inflight) finishQueuedEdits(b, true);
  anchorsChanged(b);
  for (const fr of E.frames) if (fr.sel && fr.sel.buffer === b) Ed.frameEvent('status', fr, b);
  driveInline();
  Ed.scheduleRender();
}
const HIST_MAX = 10000, HIST_UNITS = 32 * 1024 * 1024;
function batchUnits(ops: EdOTOp[]) {
  let n = 0;
  for (const [, del, ins] of ops) n += 1 + del.length + ins.length;
  return n;
}
function pushHist(b: SyncBuffer, entry: SyncHist) {
  const hist = b.hist, s = b.sync;
  hist.push(entry); s.histUnits += batchUnits(entry.ops);
  let drop = 0;
  // The batches of the newest undo group stay, however large it is.
  const newest = (h: SyncHist) => h === entry || !!h.undo && h.cid === entry.cid && h.undo.g === entry.undo?.g;
  while ((hist.length - drop > HIST_MAX || s.histUnits > HIST_UNITS) && !newest(hist[drop])) s.histUnits -= batchUnits(hist[drop++].ops);
  if (drop) hist.splice(0, drop);
}
/* R7.14, R7.18: the replica is discarded; unsent edits go to an offline buffer; the buffer is reopened fresh. */
function divergence(b: SyncBuffer, why: string) {
  b.sync.replicaVer = undefined;
  console.warn('edwin sync: divergence on', b.id, why);
  Ed.message(`${b.name}: ${why}; reloading it from edwind`);
  offlineCopy(b, 'diverged', why);
  discardPending(b);
  reopen(b, why, { snap: true });
}
function discardPending(b: SyncBuffer) {
  b.inflight = null; b.queue = []; b.sync.pendingGroups.clear();
  finishQueuedEdits(b, false);
}
/* CODE says for a page why B's text is set aside, REASON says it to the reader. */
function offlineCopy(b: SyncBuffer, code: 'snapshot' | 'diverged' | 'read-only' | 'no-writer' | 'gone', reason: string) {
  if (!b.inflight && !b.queue.length && !b.sync.untrackedLocal) return null;
  b.sync.untrackedLocal = false;
  const name = String(L.call('generate-new-buffer-name', [`${b.name}~offline-${timeTag()}`])); // Two in one second are two buffers.
  const nb = Ed.getBufferCreate(name);
  b.sync.setAside = name;
  nb.text = b.rope.toString(); nb.modified = true; nb.mode = b.mode;
  Ed.message(`${b.name}: your unsent edits are kept in ${name} (${reason})`);
  /* For a page that shows neither the echo area nor the buffer list. BASE: the last text edwind acknowledged. */
  sync.emit('kept-aside', { buf: b.id, copy: nb, why: code, base: String(b.sync.sverText) });
  return nb;
}
function reopen(b: SyncBuffer, why: string, opts: { snap?: boolean } = {}) {
  if (sync.state !== 'online') return;
  if (opts.snap) discardPending(b);
  sendOpen(b, opts);
}

/* ---------- compare-and-set source commands ---------- */
type GuardHistory = { move: SharedMove; tree: UndoTree<SharedEdge>; group: SharedGroup; base: number; ops: EdOTOp[] };
type GuardRequest = PromiseWithResolvers<void> & {
  buffer: SyncBuffer; rid: string; tag: SyncUndo & { g: string }; socket: EdTransport;
  incarnation: string; base: number; visibleVer: number; ops: EdOTOp[];
  result?: boolean; installed?: boolean; reconcile?: boolean;
  deadline?: SyncTimer;
  history?: GuardHistory; delivery?: EdGuardDelivery; deferred?: SharedGroup[];
};
const guardedHistory = new WeakMap<EdGuardHistory, GuardHistory>();

function guardReady(b: SyncBuffer) {
  return !!b.shared && sync.buffers.get(b.id) === b && sync.state === 'online' && !!sync.sockOpen &&
    !sync.closing && !sync.epochChanged && sync.welcome?.caps.guardedEdit === true &&
    b.sync.openedOn === sync.sock && !!b.sync.incarnation && !b.sync.opening && !b.sync.snap && !b.sync.guarded &&
    b.sver >= 0 && !b.inflight && !b.queue.length && b.sync.replicaVer === b.ver &&
    b.rope.length === b.sync.sverText.length && !b.readOnly && !b.fileFormat?.binary;
}
function guardShared(b: SyncBuffer) {
  if (!guardReady(b)) return null;
  const { id, ver, sver } = b, { incarnation, historyEpoch } = b.sync, { sock } = sync;
  return () => guardReady(b) && b.id === id && b.ver === ver && b.sver === sver &&
    b.sync.incarnation === incarnation && b.sync.historyEpoch === historyEpoch && sync.sock === sock;
}
function guardError(b: SyncBuffer, why: string, code: string) {
  return Object.assign(new Error(`${b.name}: ${why}`), { code });
}
function sameGuardOps(expected: readonly EdOTOp[], actual: readonly EdOTOp[]) {
  let i = 0;
  for (const [pos, del, ins] of expected) if (del || ins) {
    while (i < actual.length && !actual[i][1] && !actual[i][2]) i++;
    const op = actual[i++];
    if (!op || op[0] !== pos || op[1] !== del || op[2] !== ins) return false;
  }
  while (i < actual.length && !actual[i][1] && !actual[i][2]) i++;
  return i === actual.length;
}
async function commitGuarded(b: SyncBuffer, valid: () => boolean, ops: EdAppliedOp[], history?: EdGuardHistory, delivery?: EdGuardDelivery) {
  const ready = guardShared(b);
  if (!ready || !valid() || !ready())
    throw guardError(b, 'the guarded edit no longer has a current acknowledged source', 'stale_guard');
  const s = b.sync;
  const planned = history && guardedHistory.get(history);
  if (history && (!planned || planned.base !== b.sver || !guardHistoryCurrent(b, planned) || !sameGuardOps(planned.ops, ops)))
    throw guardError(b, 'the guarded history edge is no longer current', 'stale_guard');
  if (guardHigh === Number.MAX_SAFE_INTEGER) throw guardError(b, 'guarded command sequence exhausted', 'bad_request');
  const rid = String(++guardHigh), g = `guarded-${rid}`;
  const tag = !planned ? { g } : planned.move.undo ? { g, of: planned.group.key } : { g, re: planned.group.key };
  const line = JSON.stringify({ t: 'guarded-edit', rid, buf: b.id, incarnation: s.incarnation, base: b.sver, ops, undo: tag });
  if (!editLineFits(line)) throw guardError(b, 'guarded edit exceeds the encoded byte budget', 'too_large');
  const request: GuardRequest = {
    ...Promise.withResolvers<void>(), buffer: b, rid, tag, socket: sync.sock!, incarnation: s.incarnation!,
    base: b.sver, visibleVer: b.ver, ops, history: planned, delivery,
  };
  s.g = undefined;
  s.guarded = request; s.guardedPending = true;
  guardedRequests.set(rid, request);
  // Start at submission, not delivery. A silent socket and an unavailable daemon
  // both have to release the command (and its captured view) without a resend.
  request.deadline = setTimeout(() => stopWaiting(request, 'timed out waiting for edwind'), 5000);
  request.deadline.unref?.();
  if (!send(line)) finishGuard(request, 'could not send the guarded edit to edwind', 'disconnected');
  else statusChanged();
  return request.promise;
}
function publishDeferredGroups(guard: GuardRequest) {
  if (!guard.deferred) return;
  for (const group of guard.deferred) appendShared(guard.buffer, group);
  guard.deferred = undefined;
}
function finishGuard(guard: GuardRequest, why?: string, code = 'guarded_unknown') {
  guardedRequests.delete(guard.rid);
  clearTimeout(guard.deadline);
  const b = guard.buffer;
  publishDeferredGroups(guard);
  b.sync.guarded = undefined; b.sync.guardedPending = false;
  if (why) guard.reject(guardError(b, why, code));
  else guard.resolve();
  statusChanged();
}
function unknownGuard(guard: GuardRequest, why: string) {
  finishGuard(guard, guard.result || guard.installed ?
    `edwind accepted the guarded edit, but the current replica could not confirm it (${why}); inspect the source before retrying` :
    `guarded edit outcome is unknown (${why}); inspect the source before retrying`);
}
function stopWaiting(guard: GuardRequest, why: string) {
  if (guard.installed && !guard.reconcile) { finishGuard(guard); return; } // exact durable delivery, even without the reply
  const b = guard.buffer;
  if (!guard.installed) b.sync.late.push({ guard, after: b.sync.tree.current });
  unknownGuard(guard, why);
  // The missing batch may already be durable. Reopen for history, never resend
  // the command, and don't reuse a projection callback on any late delivery.
  if (sync.state === 'online' && !b.sync.opening) sendOpen(b);
}

function checkHistoryIdle(b: SyncBuffer) {
  if (b.sync.pendingUndo) signal('user-error', 'A change hook cannot undo or redo while an undo or redo is made');
  if (b.sync.guarded && !b.sync.guarded.installed)
    signal('user-error', `${b.name}: wait for the pending guarded edit before changing source history`);
}
/* Before a move through the history: not in a command that has changed the text here, whose step is still being made. */
function checkHistoryMove(b: SyncBuffer) {
  checkHistoryIdle(b);
  const s = b.sync;
  if (b.pin < b.ver && s.g !== undefined && s.gCmd === E.cmdSeq) signal('user-error', Ed.UNDO_INSIDE);
}
function guardHistoryCurrent(b: SyncBuffer, { tree, move: { node, undo }, group }: GuardHistory) {
  return b.sync.tree === tree &&
    (undo ? tree.current === node && node.data.group === group : tree.current === node.parent && node.data.inverse === group);
}
function planGuardedHistory(b: SyncBuffer, undo: boolean, branch?: number): EdGuardHistory {
  if (!guardReady(b))
    throw guardError(b, 'guarded history needs an acknowledged source with no pending edits', 'stale_guard');
  const tree = b.sync.tree, current = tree.current;
  const node = undo ? (current.parent ? current : null) :
    branch === undefined ? current.preferred : current.children[branch - 1];
  const group = node && (undo ? node.data.group : node.data.inverse);
  const floor = historyFloor(b);
  if (!node || group?.from == null || group.from < floor)
    throw guardError(b, `no recent exact ${undo ? 'undo' : 'redo'} edge is available`, 'stale_guard');
  const start = group.from - floor, ops: EdOTOp[] = [];
  let version = b.sver;
  // Bounded history must invert exactly one contiguous group at the tail. No OT
  // through any later batch, no cancellation heuristics, and no search for an older group.
  for (let i = b.hist.length - 1; i >= start; i--) {
    const item = b.hist[i];
    if (item.ver !== version-- || item.cid !== sync.cid || item.undo?.g !== group.key)
      throw guardError(b, `intervening source edits prevent exact ${undo ? 'undo' : 'redo'}`, 'stale_guard');
    for (let j = item.ops.length - 1; j >= 0; j--) {
      const [pos, del, ins] = item.ops[j];
      if (del || ins) ops.push([pos, ins, del]);
    }
  }
  if (!ops.length || version !== group.from - 1)
    throw guardError(b, `no exact ${undo ? 'undo' : 'redo'} edits remain`, 'stale_guard');
  const plan = { ops, g: group.key };
  guardedHistory.set(plan, { move: { node, undo }, tree, group, base: b.sver, ops });
  return plan;
}
function applyGuardHistory(guard: GuardRequest, from: number) {
  const b = guard.buffer, planned = guard.history, { g } = guard.tag;
  if (!planned || !guardHistoryCurrent(b, planned)) { appendShared(b, { key: g, from }); return; }
  const { tree, move: { node, undo }, group: old } = planned;
  old.cursors = undefined;
  const group = { key: g, from };
  if (undo) { node.data.inverse = group; tree.move(node.parent!); }
  else { node.data.group = group; tree.move(node); }
}
/* What was changed here after the guarded edit was sent stays after it. */
function recordLateGuard(b: SyncBuffer, { guard, after }: SyncBufState['late'][number], from: number) {
  const { tree } = b.sync;
  let next = tree.current;
  while (next.parent && next.parent !== after) next = next.parent;
  if (next.parent) { tree.insert(next, { group: { key: guard.tag.g, from }, inverse: null }); tree.addWeight(0); }
  else applyGuardHistory(guard, from);
}
H.guardShared = b => guardShared(b as SyncBuffer);
H.cancelGuarded = source => {
  const guard = (source as SyncBuffer).sync?.guarded;
  if (!guard) return false;
  stopWaiting(guard, 'stopped waiting for edwind');
  return true;
};
H.commitGuarded = (b, valid, ops, history, delivery) => commitGuarded(b as SyncBuffer, valid, ops, history, delivery);
H.planGuardedHistory = (b, undo, branch) => planGuardedHistory(b as SyncBuffer, undo, branch);

/* ---------- undo (R6.15-R6.19) ---------- */
function pendingShared(b: SyncBuffer, key: SharedGroup['key']): SharedGroup {
  const group = { key, from: null, epoch: b.sync.historyEpoch };
  b.sync.pendingGroups.set(key, group);
  return group;
}
function recordShared(b: SyncBuffer, key: SharedGroup['key'], from?: number) {
  const s = b.sync, tree = s.tree;
  const current = tree.current.data.group;
  if (current?.key === key) {
    if (from === undefined) s.pendingGroups.set(key, current);
    return;
  }
  if (from !== undefined) s.g = undefined;
  if (from === undefined) appendShared(b, pendingShared(b, key), Ed.timerActive ? undefined : E.macroRun);
  else appendShared(b, { key, from });
}
function appendShared(b: SyncBuffer, group: SharedGroup, run?: number) {
  const tree = b.sync.tree;
  tree.append({ group, inverse: null }, run);
  tree.addWeight(0);
}
H.endInsertGroup = b => { if (b.sync) (b as SyncBuffer).sync.g = undefined; };
H.finishCursorUndo = (buffer, command) => {
  const b = buffer as SyncBuffer, s = b.sync, one = !command.cursors;
  const at = (pt: number): EdCursorSnapshot => ({ window: 0, positions: [{ pt, mark: null, markActive: false, visual: null }] });
  const before = command.cursors ?? at(command.pt);
  if (!s || E.noUndo || s.gWindow !== (one ? undefined : before.window)) return;
  const group = s.g === undefined ? undefined : s.pendingGroups.get(s.g) ?? s.tree.current.data.group;
  if (!group || group.key !== s.g) return;
  const changed = s.gCmd === E.cmdSeq;
  // Leaving Insert moves the cursors without editing. Update only if the stored
  // positions still describe the revision containing the group's last edit.
  if (!changed && !(s.gSession && group.cursors?.ver === b.ver && !H.inSession?.(b))) return;
  const after = one ? at(b.pt) : globalThis.EdCursors?.snapshot(b, before.window);
  if (after) group.cursors = { before: group.cursors?.before ?? before, after, ver: b.ver, one };
};
const historyFloor = (b: SyncBuffer) => b.hist[0]?.ver ?? b.sver + 1;
function groupAvailable(b: SyncBuffer, group: SharedGroup | null) {
  return !group || (group.from === null ? b.sync.pendingGroups.get(group.key) === group : group.from >= historyFloor(b));
}
function applyUndoBatch(b: SyncBuffer, ops: EdOTOp[], undo: NonNullable<SyncBufState['pendingUndo']>) {
  b.sync.pendingUndo = undo;
  try { Ed.applyOps(b, ops, 'local'); }
  finally {
    b.sync.pendingUndo = null;
    if (undo.parts.length) b.modified = true;
    // Only all that was asked for counts as the undo of the group.
    for (const { ops: part, asked } of undo.parts) local(b, part, asked && undo.made === ops.length ? undo.tag : { g: undo.tag.g });
  }
  b.pt = Math.min(ops[0][0] + ops[0][2].length, b.rope.length);
  H.clampPoint?.(b);
}
type SharedMove = { node: UndoNode<SharedEdge>; undo: boolean };
function sharedMoves(tree: UndoTree<SharedEdge>, id: number): SharedMove[] {
  const { up, down } = tree.path(tree.get(id));
  return [...up.map(node => ({ node, undo: true })), ...down.map(node => ({ node, undo: false }))];
}
type SharedStep = {
  ops: EdOTOp[]; tag: SyncUndo | null; partial: string | null;
  cursors?: Omit<SharedCursors, 'ver'>;
};
function shiftCursors(positions: EdCursorSnapshot['positions'], pos: number, del: number, ins: number) {
  for (const p of positions) {
    p.pt = OT.shiftMarker(p.pt, 'after', pos, del, ins);
    if (p.mark !== null) p.mark = OT.shiftMarker(p.mark, 'before', pos, del, ins);
  }
}
function shiftPendingCursors(snapshot: EdCursorSnapshot, op: EdTextOperation) {
  // Like OT.toOps, treat a neighboring insert and delete as a replacement. Cursor
  // rebasing only needs lengths; the intermediate pending text need not be rebuilt.
  let pos = 0;
  for (let i = 0; i < op.c.length; i++) {
    const part = op.c[i];
    if (typeof part === 'number' && part > 0) { pos += part; continue; }
    const ins = typeof part === 'string' ? part.length : 0;
    let del = typeof part === 'number' ? -part : 0;
    const next = op.c[i + 1];
    if (ins && typeof next === 'number' && next < 0) { del = -next; i++; }
    shiftCursors(snapshot.positions, pos, del, ins);
    pos += ins;
  }
}
function rebaseCursors(snapshot: EdCursorSnapshot, batches: { ops: EdOTOp[] }[], from = 0) {
  const positions = snapshot.positions.map(p => ({ ...p }));
  for (let i = from; i < batches.length; i++) for (const [pos, del, ins] of batches[i].ops)
    shiftCursors(positions, pos, del.length, ins.length);
  return { window: snapshot.window, positions };
}
type SharedPlan = { readonly text: string; step(i: number, sliced: boolean): Generator<void, SharedStep> };
function planShared(b: SyncBuffer, moves: SharedMove[]): SharedPlan {
  const groups = moves.map(({ node, undo }) => undo ? node.data.group : node.data.inverse);
  const floor = historyFloor(b);
  let from = b.sver + 1;
  for (const g of groups) {
    if (g && g.from !== null) {
      if (g.from < floor) signal('user-error', 'Undo branch is older than the retained replica history; use the daemon journal');
      from = Math.min(from, g.from);
    }
  }
  const cid = sync.cid, next = groupCount;
  groupCount += moves.length;
  // Capture immutable ops and tags. Incoming edits replace pending ops arrays; acks and trimming
  // can mutate the live history array and group metadata but cannot mutate this snapshot.
  const items: SyncHistItem[] = b.hist.slice(from - floor);
  const pending = new Map<SharedGroup['key'], number>();
  function addPending(q: SyncBatch) {
    if (!pending.has(q.undo.g)) pending.set(q.undo.g, items.length);
    items.push({ ops: q.ops.slice(), cid, undo: q.undo }); // a later edit of the group is added to the array
  }
  if (b.inflight) addPending(b.inflight);
  for (const q of b.queue) addPending(q);
  const starts = groups.map(g => {
    if (!g) return -1;
    const first = g.from === null ? pending.get(g.key) : g.from - from;
    if (first === undefined || items[first]?.cid !== cid || items[first]?.undo?.g !== g.key)
      return signal('user-error', 'Undo branch is no longer available') as never;
    return first;
  });
  let foreign = items.length - 1;
  while (foreign >= 0 && items[foreign].cid === cid) foreign--;
  let text = b.text;
  return {
    get text() { return text; },
    *step(i: number, sliced: boolean): Generator<void, SharedStep> {
      const group = groups[i], first = starts[i];
      if (!group) return { ops: [], tag: null, partial: null };
      // Redo inverts the undo group. Starting at that inverse excludes the original group, and OT
      // cancels later complete undo pairs before transforming through the remaining remote edits.
      const saved = group.cursors;
      let target: EdCursorSnapshot | undefined;
      const r = yield* OT.undoSteps({ cid, g: group.key }, items, text, first, sliced,
        saved && (batches => { target = rebaseCursors(saved.before, batches); }));
      const ops = OT.toOps(r.op, text), partial = r.partial ? (foreign > first ? writerLabel(items[foreign].by) : 'another writer') : null;
      if (!ops.length) return { ops, tag: null, partial };
      const after = yield* OT.applySteps(text, ops, false, sliced);
      if (after === text) return { ops: [], tag: null, partial };
      const g = next + i + 1;
      const tag: SyncUndo = moves[i].undo ? { g, of: group.key } : { g, re: group.key };
      let cursors: SharedStep['cursors'];
      if (saved && target) {
        let last = items.length - 1;
        while (last > first && (items[last].cid !== cid || items[last].undo?.g !== group.key)) last--;
        // The inverse becomes the next undoable group, with rebased snapshots
        // of the cursors on its two sides.
        cursors = { before: rebaseCursors(saved.after, items, last + 1), after: target, one: saved.one };
      }
      items.push({ ops, undo: tag, cid });
      text = after;
      return { ops, tag, partial, cursors };
    },
  };
}
const priorCheckEdit = Ed.hooks.checkEdit;
Ed.hooks.checkEdit = (b, pos, del, ins) => {
  priorCheckEdit?.(b, pos, del, ins);
  if (sync.started && b.shared && sync.applying !== b && E.editOrigin === 'local' && !OT.keepsPairs(b.rope, pos, del, ins))
    L.signal('user-error', 'A shared buffer takes only whole characters');
};
function applySharedStep(b: SyncBuffer, { node, undo }: SharedMove, { ops, tag, partial, cursors }: SharedStep, changed = false) {
  const s = b.sync;
  s.g = undefined;
  const group = tag ? pendingShared(b, tag.g) : null;
  const previous = undo ? node.data.group : node.data.inverse, was = { ...node.data }, saved = previous?.cursors;
  if (previous) previous.cursors = undefined;
  if (undo) { node.data.inverse = group; s.tree.move(node.parent!); }
  else { node.data.group = group; s.tree.move(node); }
  let hooked = false;
  if (tag) {
    const undoing: NonNullable<SyncBufState['pendingUndo']> = { tag, ops, made: 0, parts: [] };
    try { applyUndoBatch(b, ops, undoing); }
    catch (e) {
      if (undoing.made < ops.length) {
        /* A change hook stopped it. The group is as it was, and what was changed until then is a change after it. */
        Object.assign(node.data, was);
        if (previous) previous.cursors = saved;
        s.tree.move(undo ? node : node.parent!);
        if (undoing.parts.length) appendShared(b, group!); else s.pendingGroups.delete(tag.g);
      }
      throw e;
    }
    hooked = undoing.parts.some(part => !part.asked);
  }
  if (group && cursors) {
    group.cursors = { ...cursors, ver: b.ver };
    if (!cursors.one) globalThis.EdCursors?.restore(b, cursors.after);
    else {
      let from = Infinity, to = 0;
      for (const [pos, del, ins] of ops) { from = Math.min(from, pos); to = Math.max(to, pos + del.length) + ins.length - del.length; }
      if (hooked) to = from = Math.min(from, b.rope.length); // The text is no longer what this step alone would make of it.
      const now = b.rope.slice(from, to), old = hooked ? '' : OT.apply(now, OT.invert(ops).map(([pos, del, ins]): EdOTOp => [pos - from, del, ins]));
      b.pt = Ed.undoPoint(b, undo ? cursors.after.positions[0].pt : undefined, Ed.firstChange(b.rope, from, String(old), now), from, to);
      H.clampPoint?.(b);
    }
  }
  if (changed && !tag) return; // What the step before it said still holds.
  const action = undo ? 'Undo' : 'Redo';
  Ed.message(partial ? `${action} (partial: changed by ${partial})` : tag ? action : `${action} (nothing left of that change)`);
}
function shortSharedMove(b: SyncBuffer, move: SharedMove, changed = false) {
  const step = planShared(b, [move]).step(0, false).next();
  if (!step.done) throw new Error('Synchronous shared undo suspended');
  applySharedStep(b, move, step.value, changed);
  return !!step.value.tag;
}
function nextSharedTurn() {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}
async function planSharedRoute(plan: SharedPlan, length: number, check?: () => void) {
  const steps: SharedStep[] = [];
  await nextSharedTurn();
  check?.();
  let deadline = performance.now() + 4;
  for (let i = 0; i < length; i++) {
    const walk = plan.step(i, true);
    for (;;) {
      if (performance.now() >= deadline) {
        await nextSharedTurn();
        check?.();
        deadline = performance.now() + 4;
      }
      const r = walk.next();
      if (r.done) { steps.push(r.value); break; }
    }
  }
  return steps;
}
async function checkoutShared(b: SyncBuffer, id: number, abort?: { readonly aborted: boolean }) {
  const s = b.sync, tree = s.tree, moves = sharedMoves(tree, id);
  checkHistoryMove(b);
  if (!moves.length) return;
  const { sock, state } = sync, { sver, id: buf } = b, { historyEpoch } = s;
  let expected = tree.current, version = b.ver, applied = 0;
  const check = () => {
    if (abort?.aborted) {
      if (applied) signal('user-error', 'Checkout canceled after applying part of the route');
      signal('quit', 'Checkout canceled');
    }
    checkHistoryIdle(b);
    if (!b.shared || b.id !== buf || sync.sock !== sock || sync.state !== state || sync.closing || sync.epochChanged ||
        s.opening || s.tree !== tree || s.historyEpoch !== historyEpoch || tree.current !== expected || b.ver !== version ||
        (!applied && b.sver !== sver))
      signal('user-error', applied ? 'Checkout stopped after applying part of the route: the replica changed' : 'Cannot check out undo state: the replica changed');
    Ed.checkRO(b);
  };
  check();
  // Reject an unavailable route before making any edit. Then apply one atomic undo group per turn:
  // composing groups into a single wire edit would lose the daemon's individual `undo.of` links.
  // A single large group is still atomic, just like a direct undo.
  const steps = await planSharedRoute(planShared(b, moves), moves.length, check);
  check();
  for (let i = 0; i < moves.length; i++) {
    if (i) {
      await nextSharedTurn();
      check();
    }
    const move = moves[i], step = steps[i];
    expected = move.undo ? move.node.parent! : move.node;
    version += step.ops.length;
    applySharedStep(b, move, step);
    applied++;
  }
}
/* The undo or redo of a step of a macro is its own edits reversed, as long as nothing else has happened to the text: then
   it need not be brought through the history, which would take a time that grows with the steps after it. BATCHES has the
   edits of a step, the last batch first. */
const PLAIN_OPS = 128;
function plainStep(b: SyncBuffer, group: SharedGroup, batches: EdOTOp[][], undo: boolean): SharedStep {
  const g = ++groupCount, r = b.rope, saved = group.cursors, nothing: SharedStep = { ops: [], tag: null, partial: null };
  let op = OT.fromOps([], r.length);
  for (const ops of batches) op = OT.compose(op, OT.fromOps(OT.invert(ops.filter(([, del, ins]) => del !== ins)), op.targetLen));
  const ops = OT.toOps(op, r);
  if (!ops.length) return nothing;
  let s = r.length, e = 0, grown = 0;
  for (const [pos, del, ins] of ops) { s = Math.min(s, pos); e = Math.max(e, pos + del.length - grown); grown += ins.length - del.length; }
  if (!grown) {
    const text = r.slice(s, e);
    if (OT.apply(text, ops.map(([pos, del, ins]): EdOTOp => [pos - s, del, ins])) === text) return nothing;
  }
  return { ops, tag: undo ? { g, of: group.key } : { g, re: group.key }, partial: null,
    cursors: saved && { before: rebaseCursors(saved.after, []), after: rebaseCursors(saved.before, []), one: saved.one } };
}
/* The steps from the current one towards TO that plainStep may take: they are the end of the history, each is there from
   its beginning, and no edit has come from edwind since it was begun. */
function plainSteps(b: SyncBuffer, to: UndoNode<SharedEdge>, undo: boolean) {
  const steps = new Map<SharedGroup, EdOTOp[][]>(), { tree, historyEpoch } = b.sync, { hist } = b;
  const pending = b.inflight ? [b.inflight, ...b.queue] : b.queue;
  let i = hist.length + pending.length;
  const batch = () => (i > hist.length ? pending[i - hist.length - 1] : hist[i - 1]?.cid === sync.cid ? hist[i - 1] : undefined);
  for (let n = tree.current; n !== to;) {
    if (!undo) n = n.preferred!;
    const group = undo ? n.data.group : n.data.inverse;
    if (undo) n = n.parent!;
    if (!group) continue; // it changed nothing
    const batches: EdOTOp[][] = [];
    let ops = 0;
    for (let q = batch(); q?.undo?.g === group.key; q = batch()) { batches.push(q.ops); ops += q.ops.length; i--; }
    if (!batches.length || ops > PLAIN_OPS || group.epoch !== historyEpoch || group.from !== null && hist[i]?.ver !== group.from) break;
    steps.set(group, batches);
  }
  return steps;
}
/* Whether it changed anything itself; others may have written meanwhile. */
async function walkShared(b: SyncBuffer, to: UndoNode<SharedEdge>, undo: boolean, abort: { readonly aborted: boolean }) {
  const s = b.sync, { tree, stopped } = s;
  // A walk that C-g stopped goes on, if the text is still the one it left.
  const plain = stopped?.at === tree.current && stopped.ver === b.ver && stopped.undo === undo ? stopped.plain : plainSteps(b, to, undo);
  s.stopped = undefined;
  let version = b.ver, changed = false;
  E.noUndo = true;
  for (let until = performance.now() + 8; tree.current !== to;) {
    checkHistoryMove(b);
    Ed.checkRO(b);
    const node = undo ? tree.current : tree.current.preferred!, group = undo ? node.data.group : node.data.inverse;
    if (undo && !groupAvailable(b, group)) signal('user-error', 'Only the last part of the macro can be undone');
    const batches = group && b.ver === version && group.epoch === s.historyEpoch && plain.get(group);
    if (batches) {
      const step = plainStep(b, group, batches, undo);
      version += step.ops.length;
      applySharedStep(b, { node, undo }, step, changed);
      if (step.tag) changed = true;
    } else if (shortSharedMove(b, { node, undo }, changed)) changed = true; // and so are the steps after it, since b.ver has moved on
    if (performance.now() < until) continue;
    const at = tree.current;
    await nextSharedTurn();
    if (abort.aborted) {
      if (b.ver === version) s.stopped = { at, ver: version, undo, plain };
      L.quit(true);
    }
    if (!b.shared || b.sync !== s || s.tree !== tree || tree.current !== at) signal('user-error', `${undo ? 'Undo' : 'Redo'} stopped: the history changed`);
    until = performance.now() + 8;
  }
  return changed;
}
/* Undo and redo pass over a step that changes nothing, unless its BRANCH was asked for. With MACROS they stop before a
   macro that they come to so, and return true: the caller takes it as one step. */
function undoShared(b: SyncBuffer, macros = false) {
  checkHistoryMove(b);
  Ed.checkRO(b);
  const tree = b.sync.tree;
  while (tree.current.parent && groupAvailable(b, tree.current.data.group)) {
    if (shortSharedMove(b, { node: tree.current, undo: true })) return false;
    if (macros && tree.macro(true)) return true;
  }
  if (sync.state !== 'online') signal('user-error', 'No further undo information');
  call({ cmd: 'undo', buf: b.id }).then(r => { Ed.message(r.error ? r.error.report : r.msg || (r.value ? 'Undo' : 'No further undo information')); Ed.scheduleRender(); });
  return false;
}
function redoShared(b: SyncBuffer, branch?: number, macros = false) {
  checkHistoryMove(b);
  const { tree } = b.sync, { current } = tree;
  let node = branch === undefined ? current.preferred : current.children[branch - 1];
  if (!node) return signal('user-error', branch === undefined ? 'Already at newest change' : 'No such redo branch');
  Ed.checkRO(b);
  for (; node; node = node.preferred) {
    if (shortSharedMove(b, { node, undo: false }) || branch !== undefined || tree.current !== node) return false;
    if (macros && tree.macro(false)) return true;
  }
  return signal('user-error', 'Already at newest change');
}
H.undoShared = undoShared as (b: EdBuffer, macros?: boolean) => unknown;
H.redoShared = redoShared as (b: EdBuffer, branch?: number, macros?: boolean) => unknown;
globalThis.EdSharedHistory = {
  nodes: b => (b as SyncBuffer).sync.tree.nodes(),
  entries(buffer) {
    const b = buffer as SyncBuffer, { tree, historyEpoch } = b.sync;
    return tree.entries(() => b.shared && b.sync.tree === tree && b.sync.historyEpoch === historyEpoch);
  },
  current: b => (b as SyncBuffer).sync.tree.current.id,
  async text(buffer, id) {
    const b = buffer as SyncBuffer, moves = sharedMoves(b.sync.tree, id);
    if (!moves.length) return b.text;
    const plan = planShared(b, moves);
    await planSharedRoute(plan, moves.length);
    return plan.text;
  },
  checkout: (buffer, id, abort) => checkoutShared(buffer as SyncBuffer, id, abort),
  macro(b, undo) {
    const { tree } = (b as SyncBuffer).sync;
    return undo && !groupAvailable(b as SyncBuffer, tree.current.data.group) ? null : tree.macro(undo); // edwind has older ones
  },
  walk: (b, to, undo, abort) => walkShared(b as SyncBuffer, to as UndoNode<SharedEdge>, undo, abort),
};

/* ---------- meta, anchors (R9.12), presence (R9.13) ---------- */
function installFileFormat(b: SyncBuffer, format: EdFileFormat | null | undefined) {
  if (format?.binary && !b.fileFormat?.binary) Ed.setBufferFolds(b, []);
  b.fileFormat = format ?? undefined;
}
function shiftFaces(spans: EdTextSpan[], ops: EdAppliedOp[]) {
  for (const [pos, del, ins] of ops) Ed.shiftTextSpans(spans, pos, del.length, ins.length);
}
function acceptFaces(b: SyncBuffer, wire: NonNullable<SyncMeta['textFaces']>, ver: number) {
  if (wire.length > 32768 || ver < 0 || ver < (b.sync.facesVer ?? -1)) return;
  const spans: EdTextSpan[] = [];
  let end = 0;
  for (const r of wire) {
    if (!Array.isArray(r) || r.length !== 3) return;
    const [s, e, face] = r;
    if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || s < end || s >= e ||
        typeof face !== 'string' || !Ed.validTextFace(face)) return;
    spans.push({ s, e, value: intern(face) }); end = e;
  }
  if (ver > b.sver) { b.sync.futureFaces = { ver, spans }; b.sync.facesVer = ver; return; }
  if (ver < b.sver) {
    if (!b.hist.length || b.hist[0].ver > ver + 1) return;
    for (const h of b.hist) if (h.ver > ver) shiftFaces(spans, h.ops);
  }
  if (!spans.length || spans.at(-1)!.e <= b.sync.sverText.length) { b.sync.faces = spans; b.sync.facesVer = ver; }
}
function applyMeta(b: SyncBuffer, m: Partial<SyncMeta>, ver?: number) {
  const s = b.sync;
  const meta: EdBufferMeta = b.meta || {};
  for (const k of ['file', 'mode', 'modified', 'readOnly', 'saved', 'diskChanged', 'eol', 'fileFormat', 'fileIdentity', 'locals'] as const) if (m[k] !== undefined) (meta as Record<string, unknown>)[k] = m[k];
  b.meta = meta;
  if (Array.isArray(m.textFaces) && Number.isSafeInteger(ver)) acceptFaces(b, m.textFaces, ver!);
  if (Array.isArray(m.anchors)) {
    const at = (Number.isInteger(ver) ? ver : Number.isInteger(m.ver) ? m.ver : b.sver) as number;
    const anchors = m.anchors.map(a => ({ id: a.id, pos: a.pos, label: a.label }));
    /* Positions at version AT are brought to the current server version through the batches since. */
    if (at < b.sver) for (const h of b.hist) if (h.ver > at) for (const [pos, del, ins] of h.ops) for (const a of anchors) a.pos = OT.shiftMarker(a.pos, 'after', pos, del.length, ins.length);
    s.anchorsServer = anchors;
  }
  if (m.mode && m.mode !== b.mode) { b.mode = m.mode; b.evilState = undefined; }
  if (m.file) b.file = m.file;
  if (m.fileFormat !== undefined) installFileFormat(b, m.fileFormat);
  if (m.modified !== undefined) b.modified = !!m.modified || !!b.inflight || !!b.queue.length;
  if (m.readOnly !== undefined && b.sver >= 0) b.readOnly = !!m.readOnly;
  anchorsChanged(b);
  if (H.bufferMeta && m.locals) H.bufferMeta(b, m.locals, ver ?? b.sver);
  Ed.hooks.prepareBuffer?.(b);
  statusChanged();
}
/* Bring the server's anchors and face ranges into replica coordinates through the inflight and queued edits. */
function anchorsChanged(b: SyncBuffer) {
  const s = b.sync;
  const out = s.anchorsServer.map(a => ({ id: a.id, pos: a.pos, label: a.label }));
  const through = (ops: EdOTOp[]) => { for (const [pos, del, ins] of ops) for (const a of out) a.pos = OT.shiftMarker(a.pos, 'after', pos, del.length, ins.length); };
  if (b.inflight) through(b.inflight.ops);
  for (const q of b.queue) through(q.ops);
  b.meta.anchors = out;
  const pending = s.futureFaces;
  if (pending && pending.ver <= b.sver) {
    s.futureFaces = undefined;
    if (pending.ver === b.sver && (!pending.spans.length || pending.spans.at(-1)!.e <= s.sverText.length)) s.faces = pending.spans;
  }
  if (s.faces?.length || b.serverFaces) {
    let visible = s.faces;
    if (visible?.length) {
      visible = visible.map(run => ({ ...run })); // a local edit moves these alone
      if (b.inflight) shiftFaces(visible, b.inflight.ops);
      for (const q of b.queue) shiftFaces(visible, q.ops);
    }
    b.serverFaces = visible?.length ? visible : undefined;
    b.textFaceTick = (b.textFaceTick ?? 0) + 1;
  }
}
/* Local edits move the anchors too (R9.12). An edit that went to the end of the queue moves what is shown; going through
   the whole queue again for each edit of a command that makes very many took minutes. */
{
  const prev = H.applied;
  H.applied = (b, ops, origin) => {
    prev!(b, ops, origin);
    if (!b.shared || !b.sync || !sync.started) return;
    const anchors = b.meta?.anchors;
    if (origin !== 'local' || !anchors || sync.applying === b || b.sync.replicaVer !== b.ver) { anchorsChanged(b as SyncBuffer); return; }
    if (anchors.length) b.meta!.anchors = anchors.map(a => ({ ...a, pos: ops.reduce((p, [pos, del, ins]) => OT.shiftMarker(p, 'after', pos, del.length, ins.length), a.pos) }));
    if (b.serverFaces) {
      shiftFaces(b.serverFaces, ops);
      if (!b.serverFaces.length) b.serverFaces = undefined;
      b.textFaceTick = (b.textFaceTick ?? 0) + 1;
    }
  };
}
function onMeta(msg: SyncMetaMsg) { const b = bufOf(msg); if (!b) return; applyMeta(b, msg, msg.ver); }
function onSel(msg: SyncSelMsg) {
  const b = bufOf(msg); if (!b || !Array.isArray(msg.ranges)) return;
  const key = writerKey(msg.by);
  let p = b.presence.find(x => x.key === key);
  if (!p) { p = { key, by: msg.by, color: writerColor(key), label: writerLabel(msg.by), ranges: [], at: 0 }; b.presence.push(p); }
  p.ranges = (msg.ranges.filter(r => Array.isArray(r) && r.length === 2) as number[][]).map((r): [number, number] => [Math.max(0, Math.min(b.rope.length, r[0])), Math.max(0, Math.min(b.rope.length, r[1]))]);
  p.at = Date.now(); p.agent = msg.by && msg.by.kind === 'agent';
  b._presTick = (b._presTick || 0) + 1;
  Ed.scheduleRender();
}
function touchPresence(b: SyncBuffer, by: SyncBy | null | undefined) {
  if (!by) return;
  const key = writerKey(by), p = b.presence.find(x => x.key === key);
  if (p) { p.at = Date.now(); b._presTick = (b._presTick || 0) + 1; }
}
/* Our own point and mark, sent as sel at most 20 times a second. */
function maybeSendSel(b: SyncBuffer) {
  if (!b.shared || sync.state !== 'online') return;
  const s = b.sync;
  const r = b.markActive && b.mark !== null ? [Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)] : [b.pt, b.pt];
  const key = r[0] + ':' + r[1];
  if (s.lastSel === key) return;
  s.lastSel = key;
  if (s.selTimer) return;
  s.selTimer = setTimeout(() => { s.selTimer = null; const rr = b.markActive && b.mark !== null ? [Math.min(b.pt, b.mark), Math.max(b.pt, b.mark)] : [b.pt, b.pt]; send({ t: 'sel', buf: b.id, ranges: [rr] }); }, SEL_MS);
  if (s.selTimer.unref) s.selTimer.unref();
}
/* Other writers' cursors and regions, drawn in a frame's presence layer with the writer's colour and label. */
H.renderPresence = f => {
  let layer = f.el('presence') as (HTMLElement & { _h?: string }) | null;
  const doc = f.root!.ownerDocument;
  const bufs = Ed.leaves(f.wroot).map(w => w.buffer);
  const any = bufs.some(b => b.presence && b.presence.length);
  if (!any) { if (layer) layer.textContent = ''; return; }
  if (!layer) { layer = doc.createElement('div'); layer.className = 'ed-presence'; layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:3;overflow:hidden'; f.root!.appendChild(layer); f.parts.presence = layer; }
  const sc = Ed.frameScale(f), fr = f.root!.getBoundingClientRect(), now = Date.now();
  const parts: string[] = [];
  let fadeDue = 0;
  for (const w of Ed.leaves(f.wroot)) {
    const b = w.buffer; if (!b.presence) continue;
    for (const p of b.presence) {
      if (p.agent) { const left = AGENT_FADE_MS - (now - p.at); if (left <= 0) continue; fadeDue = fadeDue ? Math.min(fadeDue, left) : left; }
      for (const [from, to] of p.ranges) {
        if (from === to) {
          const r = Ed.rectAt(w, from, 0) || Ed.rectAt(w, Math.max(0, from - 1), 1);
          if (!r) continue;
          const x = (r.left - fr.left) / sc + (from > 0 && !Ed.rectAt(w, from, 0) ? r.width / sc : 0), y = (r.top - fr.top) / sc, h = r.height / sc;
          parts.push(`<div class="pc" style="left:${x}px;top:${y}px;height:${h}px;background:${p.color}"><span style="background:${p.color}">${esc(p.label)}</span></div>`);
        } else {
          for (const r of rangeRects(w, from, to)) parts.push(`<div class="pr" style="left:${(r.left - fr.left) / sc}px;top:${(r.top - fr.top) / sc}px;width:${r.width / sc}px;height:${r.height / sc}px;background:${p.color}"></div>`);
        }
      }
    }
  }
  const html = parts.join('');
  if (layer._h !== html) { layer.innerHTML = html; layer._h = html; }
  if (fadeDue) { clearTimeout(f._fadeTimer); f._fadeTimer = setTimeout(() => { for (const b of bufs) b._presTick = (b._presTick || 0) + 1; Ed.frameRender(); }, fadeDue + 20); }
};
function esc(s: unknown) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]); }
/* Client rects of the text from FROM to TO in window W, line by line, for the lines that are drawn. */
function rangeRects(w: EdWindow, from: number, to: number) {
  const t = w.buffer.rope, out: { left: number; top: number; width: number; height: number }[] = [];
  let ls = Ed.bol(t, from), n = 0;
  while (ls <= to && n++ < 200) {
    const le = Ed.eol(t, ls);
    const a = Math.max(from, ls), z = Math.min(to, le);
    if (z > a) { const r = Ed.rectAt(w, a, z - a); if (r && r.width) out.push(r); }
    else if (z === a && le < to) { const r = Ed.rectAt(w, a, 0); if (r) out.push({ left: r.left, top: r.top, width: Math.max(4, r.height / 3), height: r.height }); }
    if (le >= t.length) break;
    ls = le + 1;
  }
  return out;
}

/* ---------- moved, killed, display ---------- */
function onMoved(msg: SyncMovedMsg) {
  const b = bufOf(msg); if (!b) return;
  if (msg.rid && msg.rid !== b.sync.opening) return; // The answer to an open of a replica closed since, not of its namesake.
  sync.buffers.delete(b.id);
  if (b.sync.guarded) unknownGuard(b.sync.guarded, 'the source moved');
  /* This tab already holds a replica of the new id (an open of an old id edwind sent on): that one stays, and the
     replica made for the old id is dropped here only. It is not shared any more, so its kill sends no close, which
     would detach the replica that stays. Its opens settle with the one that stays. */
  const have = sync.buffers.get(msg.to);
  if (have && have !== b) {
    offlineCopy(b, 'gone', `the file moved to ${msg.to}`);
    finishQueuedEdits(b, false);
    b.shared = false; b.sync.opening = null;
    const ws = b.sync.waiters.splice(0);
    if (have.sync.opening || have.sver < 0) {
      if (ws.length) have.sync.abandonedOpen = false;
      for (const w of ws) { w.buffer = have; have.sync.waiters.push(w); }
    } else for (const w of ws) w.resolve(have);
    retireReplica(b);
    sync.emit('moved', { buf: msg.buf, to: msg.to });
    return;
  }
  b.id = msg.to; b.file = msg.to; b.name = basename(msg.to);
  sync.buffers.set(b.id, b);
  Ed.message(`${b.name}: the file moved to ${msg.to}`);
  sendOpen(b);
  sync.emit('moved', { buf: msg.buf, to: msg.to });   // the page that names the buffer by id follows (app.js)
}
function onKilled(msg: SyncKilledMsg) {
  const b = bufOf(msg); if (!b) return;
  offlineCopy(b, 'gone', 'it was killed on the server');
  finishQueuedEdits(b, false);
  sync.buffers.delete(b.id); b.shared = false;
  if (b.sync.guarded) unknownGuard(b.sync.guarded, 'the source was killed');
  b.sync.opening = null;
  settleOpen(b, Object.assign(new Error(`${b.name} was killed on the server`), { code: 'no_buffer' }));
  retireReplica(b);
  Ed.message(`${b.name} was killed on the server`);
  Ed.scheduleRender();
}
// Only an owner display grants authority. A name, subscription or stop notification cannot.
const backtraces = new WeakMap<EdBuffer, StepReceipt>();
const noReceipt: StepReceipt = { rid: '', stop: '' };
let threadPage: { receipt: StepReceipt; clear?: () => void } | undefined;
function clearThreadPage() {
  threadPage?.clear?.();
  threadPage = undefined;
}
const liveTrace = (b: EdBuffer) => b.shared && typeof b.id === 'string' && /^name:\*Backtrace \d+\*$/.test(b.id);
function displayedStep(b: EdBuffer) {
  if (!b.shared) return;
  const tag = backtraces.get(b);
  return tag ?? (liveTrace(b) ? noReceipt : undefined);
}
function installTrace(b: SyncBuffer, info: SyncDisplayMsg['debugger']) {
  if (!info || sync.buffers.get(b.id) !== b) return;
  if (typeof info === 'object' && typeof info.rid === 'string' && typeof info.stop === 'string' && info.rid && info.stop) {
    const old = backtraces.get(b);
    if (old?.rid !== info.rid || old.stop !== info.stop) backtraces.set(b, info);
  } else backtraces.set(b, noReceipt);
}
function abortDisplay(id: string, receipt: StepReceipt, report = false) {
  if (receipt === noReceipt) return signal('user-error', 'No receipt for this displayed pause; use C-g to interrupt the evaluation');
  const frame = E.frame;
  const request = receipt.kind
    ? call({ cmd: 'debugger-abort-command', buf: id, ctx: { debugStop: receipt }, frame })
    : call({ cmd: 'scheme-abort-stop', args: [receipt.rid, id, receipt.stop], buf: null, ctx: {}, frame });
  void request.then(r => {
    const text = r.error?.report ?? (!receipt.kind && r.value !== true ? 'That debugger pause is no longer active' : report ? 'Aborted' : '');
    if (text && (frame ? E.frames.includes(frame) : !E.frame)) {
      Ed.withFrame(frame, () => Ed.message(text));
      Ed.scheduleRender();
    }
  });
}
function checkStep(b: EdBuffer, receipt: object | undefined) {
  if (displayedStep(b) !== receipt) signal('user-error', 'The displayed debugger pause changed; request the action again');
}
function onDisplay(msg: SyncDisplayMsg) {
  if (msg.how === 'same-window') {
    const frame = msg.rid && sync.calls.get(msg.rid)?.frame;
    if (frame) void open(msg.buf).then(b => {
      if (!E.frames.includes(frame) || !E.buffers.includes(b)) return;
      Ed.withFrame(frame, () => {
        Ed.setWindowBuffer(b);
        if (msg.point !== undefined) frame.sel!.pt = b.pt = Math.min(msg.point, b.rope.length);
      });
      Ed.scheduleRender();
    }, Ed.reportError);
    return;
  }
  const info = msg.debugger;
  const page: typeof threadPage = info && typeof info === 'object' && info.kind === 'threads' ? { receipt: info } : undefined;
  // Only the newest display may install a page receipt, even if opening a replica is asynchronous.
  if (page) {
    clearThreadPage();
    threadPage = page;
  }
  const presented = info && ((b: SyncBuffer) => {
    if (b.id !== msg.buf) return;
    if (!page) return installTrace(b, info);
    const frame = E.frame;
    if (threadPage !== page || page.clear || !frame || frame.sel?.buffer !== b) return;
    installTrace(b, info);
    if (backtraces.get(b) !== page.receipt) return;
    const leave = () => {
      if (threadPage !== page) return;
      clearThreadPage();
      send({ t: 'threads-leave', buf: b.id, stop: page.receipt.stop });
    };
    const off = Ed.onSelectedBufferChange(frame, leave);
    const offClose = Ed.onFrameEvent(e => {
      if (e.type === 'blur' && e.frame === frame && !E.frames.includes(frame)) leave();
    });
    page.clear = () => { off(); offClose(); backtraces.delete(b); };
  });
  if (sync.emit('display', { buf: msg.buf, how: msg.how, point: msg.point, ...(presented && { presented }) })) return;
  if (!E.frame) return;
  open(msg.buf).then(b => {
    const w = Ed.popToBuffer(b, msg.point !== undefined);
    if (msg.point !== undefined) w.pt = b.pt = Math.max(0, Math.min(msg.point, b.rope.length));
    if (presented) { Ed.render(); presented(b); } else Ed.scheduleRender();
  }, e => Ed.message(String(e && e.message || e)));
}

/* ---------- calls, results, errors (section 7.4) ---------- */
/* The server version B's visible text and positions belong to: every local batch acknowledged, nothing
   opening, and the replica tracking its sequenced edits. Otherwise null. */
function settledServerVersion(b: EdBuffer): number | null {
  if (!b.shared || b.inflight || b.queue?.length || b.sync?.opening) return null;
  const sver = b.sver ?? -1;
  return sver >= 0 && b.sync?.replicaVer === b.ver ? sver : null;
}
function ctxNow(buf?: EdBuffer | null) {
  const b = buf || E.current, ctx: SyncCtx = {};
  if (b) {
    ctx.point = b.pt + 1;
    if (b.mark !== null && b.mark !== undefined) ctx.mark = b.mark + 1;
    if (b.shared) {
      ctx.buffer = b.id;
      // Only a settled replica's positions belong to sver. Snapshot it with point, before any wait.
      const ver = settledServerVersion(b);
      if (ver !== null) ctx.ver = ver;
    }
  }
  if (E.prefixArg !== null && E.prefixArg !== undefined) ctx.prefix = E.prefixArg;
  return ctx;
}
function retireEditorFrame(frame: EdFrame | null) {
  const id = editorFrames.get(frame);
  if (id === undefined) return;
  editorFrames.delete(frame);
  send({ t: 'editor-frame-close', frame: id });
}
function editorFrameId(frame: EdFrame | null) {
  if (frame) retireEditorFrame(null);
  let id = editorFrames.get(frame);
  if (id === undefined) { id = ++frameSequence; editorFrames.set(frame, id); }
  return id;
}
function pinTangle(frame: EdFrame | null): TangleLease | undefined {
  const b = E.current as SyncBuffer;
  if (!b?.shared || !b.file || b.restriction || E.frame !== frame || Ed.proc.replaying() || globalThis.EdCursors?.replaying()) return;
  const { ver, id, file } = b, { incarnation } = b.sync, socket = sync.sock, window = E.win;
  return plan => E.frame === frame && E.win === window && E.current === b && b.id === id && b.ver === ver && b.file === file &&
    !b.restriction && !!incarnation && b.sync.incarnation === incarnation && sync.buffers.get(id) === b &&
    !!socket && sync.sock === socket && b.sync.openedOn === socket && !b.sync.opening && !b.sync.snap &&
    (!plan || plan.source === id && plan.incarnation === incarnation && plan.ver === b.sver &&
      !b.inflight && !b.queue.length && b.sync.replicaVer === ver);
}
function call({ cmd, form, args, buf, ctx, frame = E.frame, rid: requestId, tangle, cancel }: SyncCallOpts = {}, live?: SyncLiveEval): Promise<SyncReply> {
  if (cancel?.cancelled) return Promise.resolve({ error: { condition: 'quit', report: 'Journal request cancelled' } });
  if (!sync.started && !live && form === undefined && typeof cmd === 'string') {
    const local = H.localBoard?.(cmd, args ?? []);
    if (local) return local;
  }
  if (sync.state !== 'online') return Promise.resolve({ error: { condition: 'offline', report: 'edwind is not connected' } });
  if (cancel && cmd === 'buffer-history') {
    const request = args?.[0], caps = sync.welcome?.caps;
    if (request && typeof request === 'object' && 'action' in request && request.action === 'restore') {
      if (caps?.historyRestoreCancel !== true)
        return Promise.resolve({ error: { condition: 'user-error', report: 'Update edwind to restore journal versions with cancellation' } });
    } else if (caps?.historyReadCancel !== true)
      return Promise.resolve({ error: { condition: 'user-error', report: 'Update edwind to browse its journal with cancellable reads' } });
  }
  if (cmd === 'babel-tangle' && sync.welcome?.caps.tangleReview !== true)
    return Promise.resolve({ error: { condition: 'user-error', report: 'This edwind cannot review export targets; update it before tangling' } });
  const rid = requestId ?? live?.rid ?? newRid();
  const frameId = editorFrameId(frame);
  const m: SyncOut = { t: 'call', rid, frame: frameId, ctx: ctx || ctxNow() };
  if (live) m.evaluation = live.evaluation;
  if (typeof form === 'string') m.form = form; else m.cmd = String(cmd);
  if (args !== undefined) m.args = args;
  const bid = typeof buf === 'string' ? buf : buf?.shared ? buf.id : buf !== null && !live && E.current?.shared ? E.current.id : undefined;
  if (bid) m.buf = bid;
  if (!tangle && (cmd === 'babel-tangle' || form !== undefined)) tangle = pinTangle(frame);
  const shown = E.sel?.buffer, ver = shown?.ver, currentWindow = shown && frame === E.frame ? Ed.captureListWindow(shown) : undefined;
  const lifecycleOrigin = currentWindow && (() => currentWindow() && Ed.bufferLive(shown!) && shown!.ver === ver);
  return new Promise(resolve => {
    if (live) sync.liveRid = rid;
    const request = { resolve: cancel ? (reply: SyncReply) => { cancel.onCancel = null; resolve(reply); } : resolve,
      frame, frameId, at: Date.now(), rid, live, inlineEpoch, tangle, lifecycleOrigin };
    sync.calls.set(rid, request);
    if (cancel) cancel.onCancel = () => {
      if (sync.calls.get(rid) === request) send({ t: 'interrupt', rid, frame: frameId });
    };
    if (!send(m)) settleCall(request, { error: { condition: 'disconnected', report: 'could not send to edwind', unsent: true } });
  });
}
function onResult(msg: SyncResultMsg) {
  const guard = msg.rid && guardedRequests.get(msg.rid);
  if (guard) {
    if (msg.error && !guard.installed) finishGuard(guard, msg.error.report, msg.error.condition);
    else if ((msg.value as { ver?: number } | null)?.ver !== guard.base + 1)
      unknownGuard(guard, 'edwind returned an unexpected result');
    else {
      guard.result = true;
      if (guard.installed && !guard.reconcile) finishGuard(guard);
    }
    return;
  }
  const c = sync.calls.get(msg.rid!); if (!c) return;
  const r: SyncReply = {}; for (const k of ['value', 'error', 'msg', 'out'] as const) if (msg[k] !== undefined) (r as Record<string, unknown>)[k] = msg[k];
  settleCall(c, r);
}
function settleCall(c: SyncCall, r: SyncReply) {
  sync.calls.delete(c.rid);
  if (c.live) {
    if (sync.liveRid === c.rid) sync.liveRid = null;
    clearSchemeStop(c.rid);
  }
  discardAsks(c.rid);
  c.resolve(r);
}

L.D('buffer-server-version', '&optional BUFFER', 'The edwind version of shared BUFFER when its replica is settled (every local edit acknowledged), as row commands send it; #f otherwise or for an unshared buffer.',
  ([b]: SchemeValue[]) => settledServerVersion(Ed.toBuffer(b ?? false)) ?? false);
L.D('server-eval-async', 'FORM', 'Evaluate FORM on the attached edwind without a buffer context. Return a cancellable future of the readable Scheme result.', ([form]: SchemeValue[]) => {
  if (Ed.proc.replaying() || globalThis.EdCursors?.replaying())
    return signal('user-error', 'Cannot evaluate on edwind during replay');
  const rid = newRid();
  const pending = call({ form: L.write(form), buf: null, ctx: {}, rid }).then(r => {
    if (r.error) return signal(r.error.condition, r.error.report);
    if (typeof r.value !== 'string') return signal('error', 'Expected a Scheme result from edwind');
    return L.read(r.value);
  });
  return globalThis.EdPool.futureFromPromise(pending, () => {
    if (sync.calls.has(rid)) send({ t: 'interrupt', rid });
  });
});
function imageQuery(from: number) {
  const rid = newRid();
  return new Promise<SyncReply>(resolve => {
    sync.calls.set(rid, { resolve, frame: E.frame, at: Date.now(), rid });
    if (!send({ t: 'image?', rid, from })) onError({ t: 'error', rid, code: 'disconnected', msg: 'could not send to edwind' });
  });
}
function refuseWriter(reason: string) {
  for (const b of sync.buffers.values()) offlineCopy(b, 'no-writer', reason);
  Ed.message(reason);
  failBootstrap(reason);
}
function onError(msg: SyncErrorMsg) {
  const code = msg.code || 'bad_request';
  if (code === 'writer_replaced' || (!msg.rid && sync.state === 'connecting' && (code === 'bad_request' || code === 'proto'))) {
    refuseWriter(msg.msg || 'edwind refused this writer');
    return;
  }
  const guard = msg.rid && guardedRequests.get(msg.rid);
  if (guard) {
    if (guard.installed) unknownGuard(guard, 'edwind reported a contradictory result');
    else finishGuard(guard, msg.msg || code, code);
    return;
  }
  const c = msg.rid && sync.calls.get(msg.rid);
  if (c) {
    settleCall(c, { error: { condition: code, report: msg.msg || code, ...(msg.reviewConflict === true ? { reviewConflict: true } : {}) } });
    return;
  }
  const b = msg.buf ? sync.buffers.get(msg.buf) : null;
  if (b && msg.rid && b.sync.opening === msg.rid) {
    /* The open failed: the buffer goes away. */
    failOpen(b, Object.assign(new Error(msg.msg || code), { code }));
    if (b.sync.abandonedOpen) return;
    Ed.message(`${b.name}: ${msg.msg || code}`);
    Ed.scheduleRender(); return;
  }
  // Guard requests use decimal rids; ordinary edits are correlated by seq.
  // An expired/cancelled guard's late refusal must not reset newer ordinary OT.
  if (msg.rid && /^[1-9]\d*$/.test(msg.rid) && Number(msg.rid) <= guardHigh) {
    if (b) b.sync.late = b.sync.late.filter(({ guard }) => guard.rid !== msg.rid); // It never comes now.
    return;
  }
  if (b && typeof msg.seq === 'number' && msg.seq !== b.inflight?.seq) return; // Of a batch set aside since, or of a killed namesake.
  switch (code) {
    case 'bad_edit':
      if (b) divergence(b, `the server refused an edit (${msg.msg})`);
      break;
    case 'stale_base':
      if (b) { Ed.message(`${b.name}: your edits were made against a version edwind no longer has`); divergence(b, 'stale base'); }
      break;
    case 'recovery_required':
    case 'read_only':
      if (b) { Ed.message(`${b.name} is read-only: ${(b.meta && b.meta.readOnly) || msg.msg}`); b.readOnly = true; if (b.inflight || b.queue.length) { offlineCopy(b, 'read-only', 'read-only'); reopen(b, 'read_only', { snap: true }); } }
      else Ed.message(msg.msg || 'read-only');
      break;
    case 'shutting_down': sync.backoff = Math.max(sync.backoff, BACKOFF_MIN); Ed.message('edwind is stopping; reconnecting'); break;
    case 'slow_client': Ed.message('edwind dropped this connection (too slow); reconnecting'); break;
    case 'proto': Ed.message('edwind speaks another protocol version: reload the page'); sync.closing = true; break;
    default:
      if (b && typeof msg.seq === 'number') { divergence(b, `edwind refused an edit (${msg.msg || code})`); break; }
      Ed.message(`edwind: ${code}${msg.msg ? ': ' + msg.msg : ''}`);
  }
  Ed.scheduleRender();
}

/* ---------- attached AI process relay ---------- */
const AI_REVIEW_MS = 120_000, AI_CONSENT_MS = 10_000, AI_ACK_MS = 5_000;
const AI_RUN_MS = { acp: 30 * 60_000, program: 30_000 };
const AI_OUTPUT_MAX = 1 << 20, AI_INPUT_MAX = 8 << 20, AI_STDIN_REVIEW_MAX = 1 << 20, AI_CHUNK = 16 << 10;
const AI_PROC_ID = /^[0-9a-f]{32}$/;
const AI_UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
type AiProcessExit = { code: number | null; signal: string | null; reason: string | null };
type FrameAiProcess = {
  id: string; rid: string; socket: EdTransport; frame: EdFrame | null;
  mode: keyof typeof AI_RUN_MS; recipient: string; argv: string[]; cwd: string; stdin: string | null;
  inputAt: number; inputBytes: number; eof: boolean;
  approved: boolean; started: boolean; cancel?: EdPromptCancel; launch?: EdReviewedAiLaunch;
  proc?: EdProc; status?: AiProcessExit; timer?: SyncTimer; ack?: SyncTimer; outputBytes: number; output: string[];
};
const aiProcesses = new Map<string, FrameAiProcess>();
const aiProcessAvailable = () => Ed.proc?.reviewedAiLaunchAvailable() === true;
const awakeAiProcess = (p: FrameAiProcess) => aiProcesses.get(p.id) === p && sync.sock === p.socket && !sync.closing && !sync.epochChanged;
const aiFramePresent = (frame: EdFrame | null) => frame ? E.frames.includes(frame) : E.frame === null;

function aiByteLength(text: string) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes++;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}
function aiAbsolute(name: unknown): name is string {
  return typeof name === 'string' && name.startsWith('/') && !name.includes('//') &&
    !/(?:^|\/)\.{1,2}(?:\/|$)/.test(name) && !AI_UNSAFE_TEXT.test(name) && name.length <= 4096 && aiByteLength(name) <= 4096;
}
function setAiTimer(p: FrameAiProcess, ms: number, expire: () => void) {
  clearTimeout(p.timer);
  p.timer = setTimeout(expire, ms);
  p.timer.unref?.();
}
function queueAiReview(msg: SyncAskMsg, frame: EdFrame | null): FrameAiProcess | undefined {
  const socket = sync.sock, x = msg.init;
  if (!socket || !aiProcessAvailable() || aiProcesses.size >= 8 || !aiFramePresent(frame) ||
      !x || typeof x !== 'object' || Object.keys(x).length !== 5) return;
  const { id, mode, argv, cwd, recipient } = x as Record<string, unknown>;
  if (typeof id !== 'string' || !AI_PROC_ID.test(id) || aiProcesses.has(id) || (mode !== 'acp' && mode !== 'program') ||
      !Array.isArray(argv) || !argv.length || argv.length > 64 || !aiAbsolute(argv[0]) || argv[0].endsWith('/') ||
      !aiAbsolute(cwd) || typeof recipient !== 'string' || !recipient.trim() || recipient.length > 512 ||
      AI_UNSAFE_TEXT.test(recipient) || aiByteLength(recipient) > 512) return;
  let total = 0;
  for (const arg of argv) {
    if (typeof arg !== 'string' || arg.length > 4096 || AI_UNSAFE_TEXT.test(arg)) return;
    const bytes = aiByteLength(arg);
    if (bytes > 4096 || (total += bytes) > 16_384) return;
  }
  let stdin: string | null = null;
  if (mode === 'program' && msg.preview !== undefined) {
    const prefix = 'Stdin (literal): ';
    if (typeof msg.preview !== 'string' || !msg.preview.startsWith(prefix) || msg.preview.length > 6 * AI_STDIN_REVIEW_MAX + prefix.length + 2) return;
    const json = msg.preview.slice(prefix.length);
    try {
      const text: unknown = JSON.parse(json);
      if (typeof text !== 'string' || /\p{Cs}/u.test(text) || aiByteLength(text) > AI_STDIN_REVIEW_MAX || JSON.stringify(text) !== json) return;
      stdin = text;
    } catch { return; }
  }
  const p: FrameAiProcess = { id, rid: msg.rid, socket, frame, mode, argv, cwd, recipient, stdin, inputAt: 0,
    inputBytes: 0, eof: false, approved: false, started: false, outputBytes: 0, output: [] };
  aiProcesses.set(id, p);
  setAiTimer(p, AI_REVIEW_MS, () => stopAiProcess(p, 'timeout'));
  return p;
}
function aiProcSend(p: FrameAiProcess, phase: string, fields?: object) {
  return sync.sock === p.socket && send({ t: 'ai.proc', id: p.id, phase, ...fields });
}
function forgetAiProcess(p: FrameAiProcess) {
  aiProcesses.delete(p.id);
  clearTimeout(p.timer);
  clearTimeout(p.ack);
}
function stopAiProcess(p: FrameAiProcess, reason: string, notify = true) {
  if (aiProcesses.get(p.id) !== p) return;
  forgetAiProcess(p);
  p.output.length = 0;
  try { p.proc?.kill('KILL'); } catch { /* process already closed */ }
  if (!p.approved && !p.started) {
    const i = sync.asks.findIndex(a => a.launch === p);
    if (i >= 0) sync.asks.splice(i, 1);
    if (p.cancel) { p.cancel.cancelled = true; p.cancel.onCancel?.(); }
    if (notify && sync.sock === p.socket) answerAsk(p.rid, { quit: true });
  } else if (notify && p.started) aiProcSend(p, 'exit', { code: null, signal: null, reason });
}
function dropAiProcesses(notify = false) {
  for (const p of aiProcesses.values()) stopAiProcess(p, 'disconnected', notify);
}
Ed.onFrameEvent(({ type, frame }) => {
  if (type === 'blur' && frame && !E.frames.includes(frame)) {
    retireEditorFrame(frame);
    for (const p of aiProcesses.values()) if (p.frame === frame) stopAiProcess(p, 'frame-closed');
  }
});

async function reviewAiLaunch(p: FrameAiProcess, cancel: EdPromptCancel) {
  try {
    p.cancel = cancel;
    p.launch = Ed.proc.reviewedAiLaunch(p, p.stdin,
      () => awakeAiProcess(p) && aiFramePresent(p.frame) && sync.calls.has(p.rid), true);
    const approved = await p.launch.approve(cancel);
    if (approved) {
      p.approved = true;
      setAiTimer(p, AI_CONSENT_MS, () => stopAiProcess(p, 'timeout'));
    }
    return { review: true, approved, id: p.id };
  } finally {
    p.cancel = undefined;
    if (!p.approved) stopAiProcess(p, 'not-approved', false);
  }
}

function pumpAiOutput(p: FrameAiProcess) {
  if (!awakeAiProcess(p) || !p.proc || p.ack !== undefined) return;
  const text = p.output.shift();
  if (text !== undefined) {
    p.ack = setTimeout(() => stopAiProcess(p, 'timeout'), AI_ACK_MS);
    p.ack.unref?.();
    if (!aiProcSend(p, 'out', { text })) stopAiProcess(p, 'disconnected', false);
  } else if (p.status) {
    forgetAiProcess(p);
    aiProcSend(p, 'exit', p.status);
  }
}
function aiOutput(p: FrameAiProcess, text: string, stderr: boolean) {
  if (!awakeAiProcess(p)) return;
  if (text.length > AI_OUTPUT_MAX - p.outputBytes || (p.outputBytes += aiByteLength(text)) > AI_OUTPUT_MAX)
    return stopAiProcess(p, 'output-limit');
  if (stderr) return; // Never forward or log stderr.
  for (let start = 0; start < text.length;) {
    const tail = p.output.at(-1), room = AI_CHUNK - (tail?.length ?? 0);
    const end = Math.min(text.length, start + (room > 1 ? room : AI_CHUNK));
    const last = text.charCodeAt(end - 1), next = text.charCodeAt(end);
    const to = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? end - 1 : end;
    if (tail !== undefined && room > 1) p.output[p.output.length - 1] = tail + text.slice(start, to);
    else p.output.push(text.slice(start, to));
    start = to;
  }
  pumpAiOutput(p);
}
function startAiProcess(p: FrameAiProcess) {
  // Consume the authorization before checking paths, even if the subsequent spawn fails.
  p.started = true;
  if (!p.approved || !awakeAiProcess(p) || !aiFramePresent(p.frame) || !sync.calls.has(p.rid) || !aiProcessAvailable())
    return stopAiProcess(p, 'not-approved');
  try {
    const proc = p.launch?.start({ onOut: text => aiOutput(p, text, false), onErr: text => aiOutput(p, text, true) });
    if (!proc || typeof proc === 'string') return stopAiProcess(p, proc ?? 'not-approved');
    if (!awakeAiProcess(p)) { proc.kill('KILL'); return; }
    p.proc = proc;
    setAiTimer(p, AI_RUN_MS[p.mode], () => stopAiProcess(p, 'timeout'));
    if (!aiProcSend(p, 'opened')) { stopAiProcess(p, 'disconnected', false); return; }
    void proc.exit.then(e => {
      if (!awakeAiProcess(p)) return;
      p.status = { code: e.code ?? null, signal: e.signal ?? null, reason: e.timedOut ? 'timeout' : e.truncated ? 'output-limit' :
        e.error || e.stdoutComplete === false ? 'output-invalid' : null };
      pumpAiOutput(p);
    }, () => stopAiProcess(p, 'launch-failed'));
    pumpAiOutput(p);
  } catch { stopAiProcess(p, 'launch-failed'); }
}
function onAiProc(msg: SyncAiProcMsg) {
  if (typeof msg.id !== 'string' || !AI_PROC_ID.test(msg.id)) return;
  const p = aiProcesses.get(msg.id), fields = Object.keys(msg).length;
  if (msg.phase === 'launch') {
    if (p?.started) return;
    if (!p || fields !== 3 || !p.approved) {
      if (p) stopAiProcess(p, 'not-approved');
      if (aiProcessAvailable()) send({ t: 'ai.proc', id: msg.id, phase: 'exit', code: null, signal: null, reason: 'not-approved' });
      return;
    }
    startAiProcess(p);
    return;
  }
  if (!p || !awakeAiProcess(p)) return;
  if (msg.phase === 'close' && fields === 3) return stopAiProcess(p, 'disconnected');
  if (!p.proc) return;
  if (msg.phase === 'read' && fields === 3 && p.ack !== undefined) {
    clearTimeout(p.ack); p.ack = undefined;
    pumpAiOutput(p);
    return;
  }
  if (p.status && (msg.phase === 'write' || msg.phase === 'eof')) return;
  try {
    if (msg.phase === 'eof' && fields === 3 && !p.eof) {
      if (p.mode === 'program' && p.inputAt !== (p.stdin?.length ?? 0)) return stopAiProcess(p, 'input-changed');
      p.eof = true;
      p.proc.closeStdin();
      return;
    }
    if (msg.phase === 'write' && fields === 4 && !p.eof && typeof msg.text === 'string' && msg.text && msg.text.length <= AI_CHUNK &&
        !/\p{Cs}/u.test(msg.text)) {
      const bytes = aiByteLength(msg.text);
      if (bytes > AI_INPUT_MAX - p.inputBytes) return stopAiProcess(p, 'input-limit');
      if (p.mode === 'program' && !p.stdin?.startsWith(msg.text, p.inputAt)) return stopAiProcess(p, 'input-changed');
      p.inputAt += msg.text.length;
      p.inputBytes += bytes;
      if (!p.proc.write(msg.text)) return stopAiProcess(p, 'input-closed');
      if (!aiProcSend(p, 'written')) stopAiProcess(p, 'disconnected', false);
      return;
    }
  } catch { return stopAiProcess(p, 'input-closed'); }
  stopAiProcess(p, 'bad-frame');
}

/* ---------- ask (R4.29, R10.10) ---------- */
function answerAsk(rid: string, answer: { quit: true } | { value: unknown }) {
  const call = sync.calls.get(rid);
  return !!call && send({ t: 'answer', rid, frame: call.frameId, ...answer });
}
function onAsk(msg: SyncAskMsg) {
  const c = sync.calls.get(msg.rid);
  if (!c) return;
  if (msg.kind === 'ai-launch') {
    const launch = queueAiReview(msg, c.frame);
    if (!launch) { answerAsk(msg.rid, { value: false }); return; }
    sync.asks.push({ rid: msg.rid, kind: msg.kind, prompt: '', init: null, table: null, frame: c.frame, launch });
    pumpAsks();
    return;
  }
  sync.asks.push({ rid: msg.rid, kind: msg.kind, prompt: String(msg.prompt || ''), init: msg.init, table: Array.isArray(msg.table) ? msg.table.map(String) : null, frame: c.frame,
    preview: typeof msg.preview === 'string' ? msg.preview : undefined });
  pumpAsks();
}
function discardAsks(rid: string) {
  for (const p of aiProcesses.values()) if (!p.started && p.rid === rid) stopAiProcess(p, 'not-approved', false);
  for (let i = sync.asks.length - 1; i >= 0; --i) if (sync.asks[i].rid === rid) sync.asks.splice(i, 1);
  const active = sync.activeAsk;
  if (active?.rid === rid && !active.cancel.cancelled) {
    active.cancel.cancelled = true;
    active.cancel.onCancel?.();
  }
}
function askBlocked(a: SyncAsk) {
  return E.pendingKeys || E.mini || E.prompt !== null || a.frame?.mini || (a.frame && a.frame.prompt !== null);
}
function pumpAsks() {
  const a = sync.asks[0];
  if (sync.askPending || sync.activeAsk || !a) return;
  sync.askPending = true;
  if (!Ed.queueLength && !askBlocked(a)) Ed.feedKey('<cmd:%sync-ask>');
  else setTimeout(() => { sync.askPending = false; pumpAsks(); }, 100);
}
H.aiReview = async (kind, prompt, text, cancel) => {
  if (!text) return { review: true, approved: false };
  const title = kind === 'ai-disclosure' ? '*AI Disclosure Review*' : kind === 'ai-tool' ? '*AI Tool Review*' : undefined;
  const preview = Ed.aiRewritePreview(text, title, kind !== 'ai-rewrite');
  try {
    const answer = await Ed.readMini(prompt, '', null, { cancel, onKey: preview.key });
    return { review: true, approved: !cancel.cancelled && answer.trim().toLowerCase() === 'yes' };
  } finally { preview.close(); }
};
L.CMD('%sync-ask', '', '', 'Answer the next ask from edwind in the calling frame\'s minibuffer (internal).', async () => {
  sync.askPending = false;
  const a = sync.asks[0];
  if (!a || sync.activeAsk) return false;
  if (askBlocked(a)) { pumpAsks(); return false; }
  sync.asks.shift();
  if (!sync.calls.has(a.rid)) { pumpAsks(); return false; }
  if (!aiFramePresent(a.frame)) {
    if (a.launch) stopAiProcess(a.launch, 'frame-closed', false);
    answerAsk(a.rid, { quit: true });
    pumpAsks();
    return false;
  }
  // A review is bound to the invoking window. Do not select another frame
  // later to solicit consent there.
  const reviewing = a.kind === 'tangle-review' || a.kind === 'lifecycle-review';
  if (!reviewing && a.frame && E.frame !== a.frame) Ed.selectFrame(a.frame);
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  sync.activeAsk = { rid: a.rid, cancel };
  let value: unknown, quit = false;
  try {
    switch (a.kind) {
      case 'tangle-review': {
        const plan = a.init as { ticket?: string; source?: string; incarnation?: string; ver?: number } | null;
        const lease = sync.calls.get(a.rid)?.tangle;
        const check = () => {
          if (!plan?.ticket || !lease?.(plan) || !a.table?.length)
            signal('user-error', 'The tangle source, frame or connection changed; export again');
        };
        check();
        const targets = a.table!;
        // Render the same ordered list we will return. Escape controls and direction overrides
        // rather than allowing a file name to hide or impersonate another destination.
        const quote = (p: string) => JSON.stringify(p).replace(/[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu,
          c => `\\u{${c.codePointAt(0)!.toString(16)}}`);
        const prompt = `Tangle into ${targets.map(quote).join(', ')}? This may overwrite those files. (y or n) `;
        for (;;) {
          const ch = L.chr(await Ed.readChar(prompt, cancel, undefined, check, true));
          check();
          if (ch === 'y' || ch === 'Y') { value = { ticket: plan!.ticket, targets }; break; }
          if (ch === 'n' || ch === 'N') { value = false; break; }
          Ed.ding();
        }
        break;
      }
      case 'lifecycle-review': {
        const request = sync.calls.get(a.rid), receipt = a.init;
        const check = () => {
          if (sync.calls.get(a.rid) !== request || !request?.lifecycleOrigin?.())
            signal('user-error', 'The lifecycle request or its original window changed');
        };
        check();
        if (typeof receipt !== 'string' || !receipt) signal('user-error', 'No lifecycle review receipt');
        const approved = await Ed.yesOrNo(a.prompt, check, true, cancel);
        check();
        value = { receipt, approved };
        break;
      }
      case 'ai-launch': value = a.launch ? await reviewAiLaunch(a.launch, cancel) : false; break;
      case 'ai-tool':
      case 'ai-disclosure':
      case 'ai-rewrite': value = await H.aiReview!(a.kind, a.prompt, a.preview ?? '', cancel); break;
      case 'completing': value = await Ed.readMini(a.prompt, a.init as string || '', () => a.table || [], { kind: 'ask', cancel }); break;
      case 'y-or-n': {
        for (;;) { const ch = L.chr(await Ed.readChar(a.prompt + '(y or n) ', cancel)); if (ch === 'y' || ch === 'Y') { value = true; break; } if (ch === 'n' || ch === 'N') { value = false; break; } Ed.ding(); }
        break;
      }
      case 'char': value = L.chr(await Ed.readChar(a.prompt, cancel)); break;
      case 'number': { const v = await Ed.readMini(a.prompt, a.init as string || '', null, { cancel }); const n = Number(v); value = v.trim() !== '' && !isNaN(n) ? n : v; break; }
      case 'yes-or-no': default: value = await Ed.readMini(a.prompt, a.init as string || '', null, { cancel }); break;
    }
  } catch (e) {
    if (!L.isQuit(e)) {
      if (reviewing && !cancel.cancelled) answerAsk(a.rid, { quit: true });
      throw e;
    }
    quit = true;
  } finally {
    sync.activeAsk = null;
    pumpAsks();
  }
  if (!cancel.cancelled) {
    if (quit) { answerAsk(a.rid, { quit: true }); E.echo = 'Quit'; }
    else if (!answerAsk(a.rid, { value }) && a.launch) stopAiProcess(a.launch, 'disconnected', false);
  }
  return false;
});
/* C-g while a call is pending interrupts it on the server (R4.37). */
{
  const prev = H.beforeKey;
  H.beforeKey = async k => {
    // A live evaluation is targeted by the development hook and an active ask answers quit itself.
    if (k === 'C-g' && sync.liveRid === null && !sync.activeAsk && sync.state === 'online') {
      for (const p of aiProcesses.values()) if (!p.started) stopAiProcess(p, 'not-approved', false);
      for (const c of sync.calls.values()) send({ t: 'interrupt', rid: c.rid });
    }
    return prev ? prev(k) : false;
  };
}

/* ---------- the image (R4.15-R4.18) ---------- */
function onImage(msg: SyncImageMsg) {
  const forms = Array.isArray(msg.forms) ? msg.forms : [];
  Ed.proc.replay(() => replayForms(msg, forms));   // R16.15: no form of the image starts a process
  if (Number.isInteger(msg.gen)) sync.gen = Math.max(sync.gen, msg.gen);
  Ed.scheduleRender();
}
function replayForms(msg: SyncImageMsg, forms: string[]) {
  for (const text of forms) {
    let read: SchemeValue[];
    try { read = L.readAll(String(text)); } catch (e) { Ed.message(`Image #${msg.gen}: unreadable form: ${Ed.errorText(e)}`); continue; }
    for (const f of read) {
      if (f instanceof L.Pair && f.car instanceof Sym && f.car.name === 'on-server') continue;   // R4.16
      try { L.resetOps(); L.ev(f); } catch (e) { Ed.message(`Image #${msg.gen}: ${String(text).slice(0, 60)}: ${Ed.errorText(e)}`); }
    }
  }
}

/* ---------- server commands and evaluation (R4.27, R4.15) ---------- */
const threadKeys = new Map([['threads-interrupt', 'i'], ['threads-visit', 'RET'], ['threads-debug', 'd'],
  ['threads-next-page', ']'], ['threads-previous-page', '[']]);
// A frame-local scratch buffer has no corresponding daemon buffer. Send
// projected data, never a Scheme expression or the surrounding manuscript.
const scratchRequests = new WeakMap<EdBuffer, string>();
function scratchSend(b: EdBuffer, start: number, end: number) {
  if (b.file || b.readOnly || b.directory) return signal('user-error', 'Send from an editable scratch buffer or an attached file');
  if (scratchRequests.has(b)) return signal('user-error', 'Microagent is already running here');
  const [format, entries] = L.call('%ai-note-regions', [(b.restriction?.s ?? 0) + 1,
    (b.restriction?.e ?? b.rope.length) + 1, end + 1, start + 1]) as [SchemeSym, SchemeValue];
  const blocks = L.arr(entries) as [SchemeSym, number, number, number, SchemeValue][];
  const parts = blocks.map(([role, lo, hi, , attrs]) =>
    [role.name, b.rope.slice(lo - 1, hi - 1), Object.fromEntries((L.arr(attrs) as SchemePair[]).map(pair => [(pair.car as SchemeSym).name, pair.cdr]))]);
  const at = blocks[blocks.length - 1][3] - 1, ver = b.ver, frame = E.frame, rid = newRid();
  scratchRequests.set(b, rid);
  void call({ cmd: 'ai-chat', args: [format.name, parts, b.mode === 'microagent-mode'], buf: null, ctx: {}, frame, rid }).then(r => {
    if (scratchRequests.get(b) !== rid || (frame && !E.frames.includes(frame))) return;
    if (r.error) throw new Error(r.error.report || r.error.condition);
    if (r.msg) Ed.message(r.msg);
    if (!Ed.bufferLive(b) || b.ver !== ver || b.file || b.readOnly) throw new Error('Buffer changed. Reply discarded.');
    const result = L.readAll(String(r.value))[0];
    const answer = Array.isArray(result) ? result[0] : result;
    if (Array.isArray(result)) Ed.setLocal(b, 'microagent--usage', result[1]);
    if (typeof answer !== 'string') throw new Error('Invalid scratch reply');
    Ed.replaceText(b, at, at, answer);
    if (format.name === 'plain') Ed.setTextProperty(b, at + 2, at + answer.length, 'ai-role', intern('assistant'), false);
  }).catch(e => Ed.message(Ed.errorText(e))).finally(() => {
    if (scratchRequests.get(b) === rid) scratchRequests.delete(b);
    Ed.scheduleRender();
  });
  return false;
}
async function serverCommand(name: string, f?: SchemeProcedure, event?: EdQueuedKey) {
  const b = E.current;
  const threadKey = threadKeys.get(name);
  const bound = threadKey || globalThis.EdSchemeDev?.stopCommand(intern(name));
  const receipt = bound ? event?.commandOrigin as StepReceipt | undefined : undefined;
  if (bound) {
    if (!receipt || receipt === noReceipt || E.frame !== event?.frame)
      return signal('user-error', 'No receipt for this displayed pause; use C-g to interrupt the evaluation');
    checkStep(b, receipt);
    if (threadKey || receipt.kind === 'threads') {
      if (receipt.kind !== 'threads' || !event.keyboard || threadKey !== event.k ||
          b.sync?.replicaVer !== b.ver || b.inflight || b.queue?.length)
        return signal('user-error', 'Use the bound key on the displayed thread page');
    }
    if (name.startsWith('inspector-') !== (receipt.kind === 'inspector'))
      return signal('user-error', 'The action does not match the displayed debugger view');
    if (name === 'debugger-abort-command' && !receipt.kind) { abortDisplay(b.id as string, receipt, true); return false; }
    if (sync.welcome?.caps.boundDebugger !== true) return signal('user-error', 'Update edwind to act on this debugger pause');
  }
  if (name === 'babel-tangle' && b.brainNote) L.signal('user-error', 'This second-brain note visits no file to tangle relative to');
  const frame = E.frame, ctx: SyncCtx & { debugStop?: StepReceipt } = receipt ? { point: event!.commandPoint! + 1, debugStop: receipt,
    ...(threadKey && { ver: b.sver }) } : ctxNow(b);
  if (name === 'microagent-login' && H.piLogin) {
    await H.piLogin(choice => {
      void call({ cmd: name, args: [choice], buf: null, ctx: {}, frame }).then(r => {
        if (!r.error) L.call('%microagent-refresh', []);
        Ed.message(r.error?.report || r.msg || 'Connected to Pi');
        Ed.scheduleRender();
      });
    });
    return false;
  }
  if (name === 'microagent-abort' && H.cancelPiLogin?.()) {
    Ed.message('Sign-in cancelled');
    return false;
  }
  if (name === 'microagent-abort' && !b.shared) {
    const rid = scratchRequests.get(b);
    if (rid) { scratchRequests.delete(b); send({ t: 'interrupt', rid }); }
    Ed.message(rid ? 'Microagent stopped' : 'No active request here');
    return false;
  }
  if (name === 'ai-chat') {
    const [start, end] = L.call('%ai-send-range', []) as number[];
    if (!b.shared) return scratchSend(b, start, end);
    if (b.restriction) return signal('user-error', 'Widen this shared buffer before sending');
    ctx.point = end + 1;
    if (start !== end) ctx.mark = start + 1;
    else delete ctx.mark;
  }
  const exporting = name === 'babel-tangle';
  if (exporting && b.restriction) return signal('user-error', 'Widen the note before tangling all outputs');
  if (exporting) Ed.checkSaveContext();
  const tangle = exporting ? pinTangle(frame) : undefined;
  if (b.shared && b.queue?.length && await waitForQueuedEdits(b) !== true)
    return signal('user-error', `${name}: queued edits could not be sent to edwind`);
  if (exporting && !tangle?.()) return signal('user-error', 'The tangle source or frame is not available; export again');
  const p = call({ cmd: name, args: [], buf: b, ctx, frame, tangle }).then(r => {
    if (frame ? !E.frames.includes(frame) : E.frame !== null) return;
    if (!r.error && (name === 'microagent-model' || name === 'microagent-preset-select')) L.call('%microagent-refresh', []);
    const text = r.error ? r.error.condition === 'quit' ? 'Quit' : `${name}: ${r.error.report || r.error.condition}` : r.msg;
    if (text) Ed.withFrame(frame, () => Ed.message(text));
    Ed.scheduleRender();
  });
  // A motion cannot prompt: the next key must see the cursor it selected.
  // Other server commands leave dispatch free to service asks and C-g.
  if (f && L.prop(f, 'server-motion')) await Ed.jobs.waitFor(p, () => {
    for (const c of sync.calls.values()) if (c.frame === frame) send({ t: 'interrupt', rid: c.rid });
  });
  return false;
}

function clearSchemeStop(rid: string) {
  if (sync.stopped?.rid !== rid) return;
  sync.stopped = null;
  globalThis.EdSchemeDev?.highlight(null);
}
function receivedSource(loc: EdSchemeLocation | null) {
  return loc?.binding?.owner && loc.binding.owner === sync.welcome?.sourceOwner ? loc : null;
}
function onSchemeStop({ rid, loc, buf, stopped, stop }: SyncSchemeStopMsg) {
  if (stopped) {
    const b = sync.buffers.get(buf);
    if (b) backtraces.set(b, noReceipt); // Revoke the old display; do not adopt the incoming pause yet.
  }
  if (sync.liveRid !== rid || (stop !== undefined && (typeof stop !== 'string' || !stop))) return;
  // An older daemon can still show the pause, but its view id alone cannot authorize an abort.
  if (!stopped) { if (sync.stopped?.stop === stop) clearSchemeStop(rid); return; }
  sync.stopped = { rid, buf, stop };
  if (sync.calls.get(rid)?.frame === E.frame) globalThis.EdSchemeDev?.highlight(receivedSource(loc));
}
function showLiveResult(cmd: string, rid: string) {
  call({ cmd, args: [rid], buf: null, ctx: {} }).then(r => {
    if (r.error) { Ed.message(r.error.report); Ed.scheduleRender(); }
  });
}
function remoteEvaluate(req: EdSchemeRequest) {
  if (sync.liveRid !== null) return false;
  const { buf } = req, rid = newRid();
  let source: SyncLiveEval['evaluation']['source'];
  if (buf) {
    const { binding, ...loc } = globalThis.EdSchemeDev.sourceOrigin(buf, req.start ?? 0, req.text);
    source = { ...loc, token: binding?.token };
  }
  const evaluation: SyncLiveEval['evaluation'] = { source, step: req.step, repl: req.retainResult ? true : undefined };
  let activity: EdJobContext | undefined, failure: SyncCondition | undefined;
  const pending = call({ form: req.text, buf, ctx: ctxNow(buf) }, {
    rid, evaluation,
    output(text) {
      if (activity?.cancelled) return;
      activity?.write(text);
      req.output?.(text);
    },
  });
  const job = Ed.jobs.start({ name: 'Evaluate Scheme', owner: buf, kind: 'network', foreground: true, quiet: true }, async ctx => {
    activity = ctx;
    const reply = await pending;
    failure = reply.error;
    if (failure?.condition === 'quit' || failure?.condition === 'aborted') return L.quit(true);
    if (failure) throw new Error(failure.report);
    return reply;
  });
  void job.promise.then(reply => req.onResult({
    printed: String(reply.value ?? ''),
    inspect: () => showLiveResult('scheme-inspect-value', rid),
    release: evaluation.repl ? () => { void call({ cmd: 'scheme-release-value', args: [rid], buf: null, ctx: {} }); } : undefined,
  }), error => {
    if (job.state === 'cancelled') {
      if (sync.liveRid === rid) remoteInterrupt();
      req.onResult({ quit: true });
    } else {
      req.onResult({ error: failure?.report ?? Ed.errorText(error),
        debug: typeof failure?.thread === 'number' ? () => showLiveResult('scheme-debug-error', rid) : undefined });
    }
  });
  return true;
}
function remoteInterrupt() {
  if (sync.state !== 'online') return false;
  const rid = sync.liveRid;
  return rid !== null && send({ t: 'interrupt', rid });
}

/* ---------- files in served mode: visit, save, revert, kill ---------- */
/* A new file outside the notes in a directory that does not exist: edwind makes a buffer only where its file can be. */
async function openInNewDirectory(name: string) {
  const dir = name.slice(0, name.lastIndexOf('/'));
  if (!await Ed.yesOrNo(`The directory ${Stack.displayPath(dir)} does not exist; make it?`)) return signal('file-error', `${dir} does not exist`);
  const made = await call({ cmd: 'fs-mkdir', args: [{ path: dir }] });
  if (made.error) return signal('file-error', made.error.report);
  Ed.message(`Made ${Stack.displayPath(dir)}`);
  const at = await call({ cmd: 'fs-stat', args: [{ path: name }] }); // edwind's own name of the file
  return open((at.value as { id?: string } | undefined)?.id ?? name, { create: true });
}
function visit(name: string, display = true, background = false, options?: { existingOnly: true }): SyncBuffer | null | Promise<SyncBuffer | false> {
  const id = String(name), destination = Ed.beginFileVisit(display, background);
  const existing = (sync.buffers.get(id) || E.buffers.find(b => b.shared && (b.id === id || b.file === id))) as SyncBuffer | undefined;
  if (existing && existing.sver >= 0) {
    if (display) Ed.setWindowBuffer(existing);
    H.visited?.(existing, id, false);
    if (display) { const notice = Ed.fileNotice(existing); if (notice) Ed.message(notice); }
    return existing;
  }
  const job = Ed.jobs.start({ name: `Open ${Ed.fileLabel(id)}`, owner: destination.origin, kind: 'network', foreground: display && !background },
    ctx => open(id, { create: !options?.existingOnly, register: ctx.onCancel }).catch(e => {
      if (e.code !== 'no_buffer' || options?.existingOnly || !display || !/[^/]\//.test(id)) throw e;
      return null; // its directory does not exist
    }));
  const arrived = (b: SyncBuffer) => {
    const show = destination.current();
    if (show) {
      Ed.setWindowBuffer(b);
      if (background) Ed.runHookSafely('window-configuration-change-hook', []);
    }
    H.visited?.(b, id, true, options?.existingOnly ? show : undefined);
    Ed.runFileVisitHooks(b);
    if (show) { const notice = Ed.fileNotice(b); if (notice) Ed.message(notice); }
    Ed.scheduleRender();
    return b;
  };
  const opened = (background || !display ? job.promise : Ed.jobs.wait(job)).then(b => {
    if (b) return arrived(b);
    if (!background) return openInNewDirectory(id).then(arrived);
    Ed.deferCommand(async () => { if (destination.current()) arrived(await openInNewDirectory(id)); });
    return false as const;
  });
  if (!background) return opened.catch(e => {
    if (options?.existingOnly || L.isQuit(e)) throw e;
    Ed.reportError(e); Ed.scheduleRender(); return false as const;
  });
  void opened.catch(e => { if (job.state !== 'cancelled') { Ed.reportError(e); Ed.scheduleRender(); } });
  return null;
}
function fileOperation(t: 'save' | 'revert' | 'set-file-coding' | 'projected-save' | 'review-save' | 'review-revert' | 'save-as', buffer: EdBuffer | string | undefined,
    options?: { coding?: EdFileCoding; incarnation?: string; base?: number; file?: string; permit?: string; frame?: number; action?: 'overwrite' | 'revert';
      name?: string; replace?: boolean; text?: string; newline?: boolean }, frame = E.frame) {
  const b = typeof buffer === 'string' ? sync.buffers.get(buffer) : buffer;
  if (!b) return Promise.resolve<SyncReply>({ error: { condition: 'error', report: 'no such buffer' } });
  if ((t === 'save' || t === 'review-save') && sync.state === 'online' && sync.welcome?.caps.reviewedSave !== true)
    return Promise.resolve<SyncReply>({ error: { condition: 'error', report: 'Upgrade edwind to save without overwriting unreviewed disk changes' } });
  if (options?.coding !== undefined && sync.welcome?.caps.fileCoding !== true)
    return Promise.resolve<SyncReply>({ error: { condition: 'error', report: 'edwind does not support choosing a file coding system' } });
  const rid = newRid(), buf = b.id;
  const { promise, resolve } = Promise.withResolvers<SyncReply>();
  // A successful explicit revert may reload identical text without sending a disk batch.
  const finish = t === 'revert' || options?.action === 'revert' || t === 'review-revert' && options?.permit
    ? (r: SyncReply) => { if (!r.error) Ed.releaseExcerpt(b); resolve(r); } : resolve;
  sync.calls.set(rid, { resolve: finish, frame, at: Date.now(), rid });
  if (!send({ t, rid, buf, ...options })) onError({ t: 'error', rid, code: 'disconnected', msg: 'could not send to edwind' });
  return promise;
}
function save(b: EdBuffer | string | undefined) { return fileOperation('save', b); }
function revert(b: EdBuffer | string | undefined, coding?: EdFileCoding) { return fileOperation('revert', b, { coding }); }
function setFileCoding(b: EdBuffer | string | undefined, coding: EdFileCoding) { return fileOperation('set-file-coding', b, { coding }); }

async function prepareSaveAs(buffer: EdBuffer, name: string, replace: boolean, frame: EdFrame | null, check: () => void) {
  const b = buffer as SyncBuffer, file = b.file, socket = sync.sock;
  const owner = frame ?? E.implicit;
  if (sync.welcome?.caps.saveAs !== true)
    return Ed.userErrorInFrame(owner, 'Upgrade edwind to write a checked server save-as', 'file-error');
  // A save-as of the same visited file does not replace a different buffer.
  // Its existing ordinary edits still need an acknowledged, exact version.
  if (!replace && (b.inflight || b.queue.length)) {
    if (await waitForQueuedEdits(b, true) !== true)
      return Ed.userErrorInFrame(owner, `${name}: server edits could not be acknowledged`, 'file-error');
    check();
  }
  const unchanged = guardShared(b), incarnation = b.sync.incarnation;
  if (!file || !unchanged || !incarnation || socket !== sync.sock || b.saving || b.meta?.diskChanged || replace && b.modified)
    return Ed.userErrorInFrame(owner, `${name}: the server save-as target is unavailable or has pending changes`, 'file-error');
  const base = b.sver, frameId = editorFrameId(frame);
  const r = await fileOperation('save-as', b, { frame: frameId, name, file, base, incarnation, replace }, frame);
  if (r.error) return Ed.userErrorInFrame(owner, r.error.report, 'file-error');
  const receipt = r.value as { permit?: string; path?: string; exists?: boolean } | undefined;
  if (!receipt?.permit || typeof receipt.path !== 'string' || typeof receipt.exists !== 'boolean')
    return Ed.userErrorInFrame(owner, `${name}: edwind did not identify the save-as target`, 'file-error');
  const { permit, path, exists } = receipt, id = b.id;
  return {
    path, exists,
    async commit(text?: string, newline?: boolean) {
      if (!unchanged() || b.file !== file || b.meta?.diskChanged || b.saving || replace && b.modified)
        return Ed.userErrorInFrame(owner, `${name}: server save-as target changed`, 'file-error');
      b.saving = true;
      try {
        const reply = await fileOperation('save-as', b, { frame: frameId, permit, text, newline }, frame);
        const saved = reply.value as { buf?: string; ver?: number; saved?: boolean } | undefined;
        if (!reply.error && (saved?.saved !== true || saved.buf !== id || saved.ver !== base && saved.ver !== base + 1))
          return Ed.userErrorInFrame(owner, `${name}: edwind did not confirm the save-as`, 'file-error');
        return reply;
      } finally { b.saving = false; Ed.scheduleRender(); }
    },
  };
}

function projectionSaveState(buffer: EdBuffer) {
  const b = buffer as SyncBuffer;
  if (!b.shared || !b.file || sync.state !== 'online' || sync.buffers.get(b.id) !== b ||
      sync.welcome?.caps.guardedEdit !== true || !b.sync.incarnation)
    return signal('user-error', `${b.file || b.name}: cannot verify its save authority; visit its source`);
  if (b.readOnly || b.fileFormat?.binary) return signal('user-error', `${b.file}: source is read-only`);
  if (!guardReady(b) || b.saving)
    return signal('user-error', `${b.file}: source has pending work; wait for it to settle before saving`);
  return { incarnation: b.sync.incarnation, base: b.sver, file: b.file };
}
async function prepareProjectionSave(b: EdBuffer): Promise<string> {
  const state = projectionSaveState(b);
  const r = await fileOperation('projected-save', b, state);
  if (r.error) return signal('file-error', r.error.report);
  const permit = (r.value as { permit?: string } | undefined)?.permit;
  if (typeof permit !== 'string' || !permit) return signal('file-error', `${state.file}: edwind did not verify the save target`);
  return permit;
}
async function saveProjection(b: EdBuffer, permit: string): Promise<void> {
  const state = projectionSaveState(b), id = b.id;
  b.saving = true; b.saveError = null;
  try {
    const r = await fileOperation('projected-save', b, { ...state, permit });
    const receipt = r.value as { buf?: string; saved?: boolean; ver?: number } | undefined;
    if (r.error || receipt?.saved !== true || receipt.buf !== id || receipt.ver !== state.base) {
      b.saveError = r.error?.report ?? `${state.file}: edwind did not confirm the source save`;
      return signal('file-error', b.saveError);
    }
  } finally { b.saving = false; Ed.scheduleRender(); }
}
/* Wait only if the dependent request would pass unsent edits on the wire. */
function waitForQueuedEdits(buffer: EdBuffer, includeInflight = false) {
  const b = buffer as SyncBuffer;
  if (sync.state !== 'online' || sync.buffers.get(b.id) !== b) return false;
  if (!b.queue.length && (!includeInflight || !b.inflight)) return true;
  const waiting = b.sync.queuedEditsSent ??= {
    ...Promise.withResolvers<boolean | 'timeout'>(),
    timer: setTimeout(() => finishQueuedEdits(b, 'timeout'), 30_000),
  };
  return waiting.promise;
}
async function prepareReviewedSave(buffer: EdBuffer, ctx: EdLifecycleContext) {
  const b = buffer as SyncBuffer, base = b.sver, frame = editorFrameId(E.frame), file = b.file;
  const socket = sync.sock;
  const validate = () => {
    ctx.check();
    if (!ctx.interactive || !file || sync.buffers.get(b.id) !== b || socket !== sync.sock || b.file !== file ||
        b.sver !== base || b.inflight || b.queue.length || b.readOnly || b.fileFormat?.binary)
      return signal('user-error', `${b.name}: the reviewed source or frame changed; save again`);
  };
  validate();
  const review = await fileOperation('review-save', b, { frame, base });
  if (review.error) return signal('file-error', `${b.name}: ${review.error.report}`);
  const target = review.value as { permit?: string; deleted?: boolean; revision?: string } | undefined;
  if (!target?.permit || typeof target.revision !== 'string')
    return signal('file-error', `${b.name}: edwind did not identify the disk revision; not saved`);
  const choices = target.deleted ? 'o: recreate, q: cancel' : 'd: diff, r: revert to disk, o: overwrite, q: cancel';
  const prompt = `${Stack.displayPath(file!)} (${target.revision}): ${choices}? `;
  return { write: async (check: () => void) => {
    const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
    const abandon = () => { cancel.cancelled = true; cancel.onCancel?.(); };
    ctx.onCancel(abandon);
    let active = true, granted: string | undefined, asking = false;
    let work: Promise<SchemeValue> | undefined;
    const authorize = (key: string) => {
      check(); validate();
      if (!active || granted !== key) return signal('user-error', 'No current approval for this shared file action');
      active = false;
    };
    const choose: SchemeProcedure = async ([decide]) => {
      if (!active || asking) return signal('user-error', 'No current shared save question');
      asking = true;
      for (;;) {
        validate();
        const key = L.chr(await Ed.readChar(prompt, cancel, undefined, validate, true))?.toLowerCase();
        validate();
        if (key === 'o' || key === 'q' || !target.deleted && (key === 'd' || key === 'r')) {
          granted = key;
          return L.apply(decide, [key]);
        }
        Ed.ding();
      }
    };
    const commit = async (revert: boolean) => {
      authorize(revert ? 'r' : 'o');
      const r = await fileOperation('review-save', b, { frame, base, permit: target.permit, action: revert ? 'revert' : 'overwrite' });
      if (r.error) return signal('file-error', `${b.name}: ${r.error.report}`);
      if (revert) { Ed.message(`Reverted ${file}`); return L.quit(true); }
      Ed.message(`Wrote ${file}`); return false;
    };
    const diff = async () => {
      authorize('d');
      await Ed.callWithEditorIO(intern('diff-buffer-with-file'), [b]); return L.quit(true);
    };
    validate();
    b.saving = true; b.saveError = null;
    try {
      await L.call('lifecycle-save--shared-review', [choose, () => work = commit(false), () => work = commit(true),
        () => work = diff(), () => L.quit(true)]);
      if (work) await work;
      if (active) return L.quit(true);
      return false;
    } finally { active = false; abandon(); b.saving = false; Ed.scheduleRender(); }
  } };
}
/* In-flight edits are already ahead of a save on the wire. If more edits are
   still queued locally, drain the queue before marking saved or continuing :wq. */
async function saveShared(b: SyncBuffer, issued?: () => boolean): Promise<boolean> {
  if (b.fileFormat?.binary) return signal('file-error', Ed.fileNotice(b) || 'Binary file (read-only)');
  const { id, file, ver } = b, socket = sync.sock;
  const current = () => (!issued || issued()) && sync.sock === socket && sync.buffers.get(id) === b &&
    b.file === file && b.ver === ver;
  while (b.queue.length) {
    const sent = await waitForQueuedEdits(b);
    if (sent === 'timeout') return signal('user-error', `${b.name}: timed out waiting for edwind to confirm edits; not saving`);
    if (!sent) return signal('user-error', `${b.name}: queued edits could not be sent; not saved`);
  }
  if (!current()) return signal('user-error', `${b.name}: save target changed; save again`);
  b.saving = true; b.saveError = null;
  const { setAside } = b.sync;
  try {
    const r = await save(b);
    if (r.error) {
      b.modified = true; b.saveError = r.error.report;
      return signal('file-error', `${b.name}: ${r.error.report}`);
    }
    if (b.sync.setAside !== setAside) return signal('file-error', `${b.name}: saved without your last edits, which are in ${b.sync.setAside}`);
    Ed.message(`Wrote ${b.file || b.id}`);
    return false;
  } finally { b.saving = false; Ed.scheduleRender(); }
}
async function prepareSharedRevert(buffer: EdBuffer, coding: EdFileCoding | undefined, ctx: EdLifecycleContext): Promise<EdLifecycleAction> {
  const b = buffer as SyncBuffer, socket = sync.sock, { id, file, sver: base } = b, { incarnation } = b.sync;
  const check = () => {
    ctx.check();
    if (!socket || sync.state !== 'online' || sync.welcome?.caps.reviewedRevert !== true ||
        sync.sock !== socket || b.sync.openedOn !== socket || sync.buffers.get(id) !== b ||
        !file || b.file !== file || !incarnation || b.sync.incarnation !== incarnation || b.sver !== base ||
        b.saving || b.inflight || b.queue.length || b.sync.opening || b.sync.snap || b.sync.guarded)
      return signal('user-error', `${file || b.name}: edwind cannot verify the revert target`);
  };
  check();
  const target = { incarnation: incarnation!, base, file: file!, coding, frame: editorFrameId(E.frame) };
  const prepared = await fileOperation('review-revert', b, target);
  if (prepared.error) return signal('file-error', prepared.error.report);
  const { permit, dirty } = (prepared.value ?? {}) as { permit?: string; dirty?: boolean };
  if (!permit || typeof permit !== 'string' || typeof dirty !== 'boolean') return signal('file-error', `${file}: no revert receipt from edwind`);
  if (dirty && !Ed.lifecycleDirty(b)) return signal('user-error', `${file}: edwind and frame disagree about unsaved edits`);
  check();
  return { async commit() {
    check();
    const r = await fileOperation('review-revert', b, { ...target, permit });
    if (r.error) return signal('file-error', r.error.report);
    Ed.message(Ed.fileNotice(b) || `${file} reloaded`); Ed.scheduleRender(); return false;
  } };
}
function setSharedFileCoding(b: EdBuffer, coding: EdFileCoding) {
  setFileCoding(b, coding).then(r => { Ed.message(r.error ? `${b.name}: ${r.error.report}` : `Save ${b.name} as ${coding}`); Ed.scheduleRender(); });
  return false;
}
function anchorAdd(buf: SyncBuffer | string, pos: number, label?: string | null, id?: string | null) {
  const bid = typeof buf === 'string' ? buf : buf.id;
  const args: unknown[] = [bid, pos]; if (label !== undefined && label !== null) args.push(label); if (id !== undefined && id !== null) { if (args.length < 3) args.push(null); args.push(id); }
  return call({ cmd: 'anchor-add', args, buf: bid, ctx: {} }).then(r => { if (r.error) throw Object.assign(new Error(r.error.report), r.error); return r.value && (r.value as { id?: unknown }).id !== undefined ? (r.value as { id?: unknown }).id : r.value; });
}
function anchorRemove(buf: SyncBuffer | string, id: string) { const bid = typeof buf === 'string' ? buf : buf.id; return call({ cmd: 'anchor-remove', args: [bid, id], buf: bid, ctx: {} }).then(r => { if (r.error) throw Object.assign(new Error(r.error.report), r.error); return r.value; }); }

/* ---------- the mode line (R9.15) and the frame events ---------- */
H.modeStatus = b => {
  if (!sync.started) return '';
  const out: string[] = [];
  if (b.shared) {
    if (b.inflight || (b.queue && b.queue.length)) out.push('•');
    if (b.sync?.guardedPending) out.push('Guarded edit pending');
    if (sync.state !== 'online') out.push('⚠ offline');
    if (b.meta && b.meta.diskChanged) out.push('⚠ disk');
  }
  return out.join(' ');
};
H.statusKey = () => (sync.started ? sync.state : '');
{
  const prev = H.postCommand;
  H.postCommand = (def, b, failed) => {
    if (prev) prev(def, b, failed);
    if (!sync.started) { if (H.localAi) afterInlineCommand(def, b, failed); return; }
    /* What is typed belongs to the undo group of the command that began the insert session with an edit (o, cw). A
       session that ended closes its group: the next change in that buffer starts a new one. */
    for (const sb of sync.buffers.values()) {
      if (!H.inSession?.(sb)) sb.sync.gSession = false;
      else if (sb.sync.gCmd === E.cmdSeq) sb.sync.gSession = true;
    }
    const f = E.frame, fb = f && f.sel ? f.sel.buffer : E.current;
    if (fb && fb.shared) maybeSendSel(fb as SyncBuffer);
    if (f && fb) { const k = fb.pt + ':' + fb.id; if (f._lastPoint !== k) { f._lastPoint = k; Ed.frameEvent('point', f, fb); } }
    afterInlineCommand(def, b, failed);
  };
}

/* Inline fills are separate from CAPF. The frame owns the only visible item and never moves it
   across intervening revisions except for an exact matching insertion at its anchor. */
type InlinePart = 'all' | 'line' | 'word';
type InlinePending = { frame: EdFrame; window: EdWindow; buffer: EdBuffer; ticket: string; point: number;
  revision: number; offset: number; manual: boolean; sent: boolean; opened: boolean;
  item?: { id: string; text: string; final: boolean }; accepting?: InlinePart; withdrawn?: boolean };
let inline: InlinePending | null = null, inlineInsertion: EdBuffer | null = null;
let inlineEpoch = 0, inlineTicket = 0, lastInlineSend = -Infinity;
let inlineTimer: ReturnType<typeof setTimeout> | undefined;
const INLINE_DEBOUNCE = 350, INLINE_INTERVAL = 1000;
L.defvar('ai-inline-automatic', false, 'Schedule an inline fill after typing. For local opt-in set this buffer-locally.');
const localAi = () => sync.started ? undefined : H.localAi;
const inlineFile = (b: EdBuffer) => localAi()?.fileBuffer(b) ?? (sync.state === 'online' && b.shared && !!b.file);
const inlineVersion = (b: EdBuffer) => localAi() ? b.ver : (b as SyncBuffer).sver;
const inlineCall = (cmd: string, b: EdBuffer, args: unknown[]) =>
  localAi()?.call(cmd, args, b) ?? call({ cmd, buf: b, ctx: {}, args });
function cancelInline(ticket: string, frame: EdFrame) {
  const local = localAi();
  if (local) local.cancel(ticket, frame);
  else if (sync.state === 'online') send({ t: 'ai-inline-cancel', ticket });
}
const inlinePlace = (p: InlinePending) => p.frame === E.frame && p.frame.sel === p.window && p.window.buffer === p.buffer
  && inlineFile(p.buffer) && !p.buffer.readOnly && !p.buffer.fileFormat?.binary
  && p.buffer.ver === p.revision && p.buffer.pt === p.point + p.offset;
const inlineVisible = (p: InlinePending) => inlinePlace(p) && !E.mini && !E.corfu && !E.isearch
  && !p.buffer.markActive && !p.buffer.visual && (globalThis.EdCursors?.count(p.window) ?? 1) === 1;
globalThis.EdInline = { ghost(w) {
  const p = inline;
  return p && p.window === w && p.item && inlineVisible(p) ? p.item.text.slice(p.offset) : '';
}, localMessage(message, frame) { onInline(message as SyncInlineMsg, frame); } };
function clearInlineTimer() { if (inlineTimer !== undefined) { clearTimeout(inlineTimer); inlineTimer = undefined; } }
function dropInline(notify = true) {
  const p = inline;
  if (!p) return;
  inline = null;
  if (notify && p.sent) cancelInline(p.ticket, p.frame);
  Ed.scheduleRender();
}
function newInline(frame: EdFrame, buffer: EdBuffer, ticket: string, manual: boolean): InlinePending {
  return { frame, window: frame.sel!, buffer, ticket, point: buffer.pt, revision: buffer.ver, offset: 0, manual, sent: false, opened: false };
}
function triggerInline(manual: boolean) {
  const f = E.frame, b = f?.sel?.buffer;
  if (!f || !b || !inlineFile(b)) {
    if (manual) {
      if (sync.started && sync.state !== 'online') signal('user-error', 'The attached editor is disconnected; reconnect to request AI completion.');
      if (!sync.started && !localAi()) signal('user-error', 'Inline AI completion is unavailable in this view.');
      signal('user-error', 'Inline completion needs a writable file buffer owned by this editor');
    }
    return;
  }
  clearInlineTimer();
  dropInline();
  const p = newInline(f, b, `f${++inlineTicket}`, manual);
  if (!inlineVisible(p)) {
    if (manual && !E.corfu) signal('user-error', 'Inline completion needs one point in a writable file buffer');
    return;
  }
  inline = p; driveInline();
}
function driveInline() {
  const p = inline;
  if (!p) return;
  if (!inlinePlace(p)) { dropInline(); return; }
  if (p.buffer.shared && (p.buffer.inflight || (p.buffer as SyncBuffer).queue.length || (p.buffer as SyncBuffer).sync.opening)) return;
  if (p.accepting && p.item) { sendInlineAccept(p); return; }
  if (p.sent) return;
  if (!inlineVisible(p)) { dropInline(); return; }
  const b = p.buffer;
  p.sent = true; lastInlineSend = performance.now();
  void inlineCall('ai-inline-start', b, [p.ticket, inlineVersion(b), p.point, p.manual ? 'manual' : 'automatic']).then(r => {
    if (r.error && p.manual && (inline === p || !inline && p.withdrawn && inlinePlace(p))) Ed.message(r.error.report);
    if (inline === p && (r.error || !r.value)) dropInline();
  });
}
function onInline(msg: SyncInlineMsg, localFrame?: EdFrame) {
  if (msg.phase === 'open') {
    const call = msg.rid ? sync.calls.get(msg.rid) : undefined, p = inline;
    const b = localFrame ? localAi()?.buffer(msg.buf) : sync.buffers.get(msg.buf), f = localFrame ?? call?.frame;
    const replica = localFrame ? undefined : b as SyncBuffer | undefined;
    const same = p?.ticket === msg.ticket && inlinePlace(p) && p.buffer === b && p.point === msg.point && inlineVersion(b!) === msg.ver;
    if (!same) {
      if (!b || !f || f !== E.frame || f.sel?.buffer !== b || b.pt !== msg.point || inlineVersion(b) !== msg.ver
        || replica && (replica.inflight || replica.queue.length || call?.inlineEpoch !== inlineEpoch) || !msg.ticket.startsWith('s')) {
        if (f) cancelInline(msg.ticket, f);
        else if (!localFrame && sync.state === 'online') send({ t: 'ai-inline-cancel', ticket: msg.ticket });
        return;
      }
      dropInline();
      inline = newInline(f, b, msg.ticket, true);
      inline.sent = true;
    }
    inline!.opened = true;
    return;
  }
  const p = inline;
  if (!p || p.ticket !== msg.ticket) return;
  if (msg.phase === 'clear') { p.withdrawn = true; dropInline(false); return; }
  if (!p.opened || !inlinePlace(p) || (p.item && (p.item.id !== msg.id || !msg.text.startsWith(p.item.text)))) { dropInline(); return; }
  p.item = { id: msg.id, text: msg.text, final: msg.final };
  if (msg.final && msg.text.length === p.offset) dropInline();
  else Ed.scheduleRender();
}
function inlineEdited(b: EdBuffer, ops: EdAppliedOp[], origin: unknown) {
  inlineEpoch++;
  const p = inline;
  if (!p || p.buffer !== b) return;
  const [op] = ops;
  if (origin !== 'local' || ops.length !== 1 || op[0] !== p.point + p.offset || op[1] || !op[2]
    || !p.item?.text.startsWith(op[2], p.offset) || b.ver !== p.revision + 1
    || (inlineInsertion !== b && E.thisCommand !== intern('self-insert-command'))) { dropInline(); return; }
  p.offset += op[2].length; p.revision = b.ver; p.accepting = undefined;
  if (p.item.final && p.offset === p.item.text.length) dropInline();
}
function afterInlineCommand(def: SchemeValue, b: EdBuffer, failed: boolean) {
  clearInlineTimer();
  if (inline && !inlinePlace(inline)) dropInline();
  if (inline || failed || E.depth > 0 || E.mini || E.corfu || E.isearch || b !== E.current || !inlineFile(b) || b.readOnly
    || L.cmdSym(def) !== intern('self-insert-command') || !truthy(L.get('ai-inline-automatic'))) return;
  const f = E.frame, pt = b.pt, ver = b.ver;
  inlineTimer = setTimeout(() => {
    inlineTimer = undefined;
    if (!inline && f === E.frame && f?.sel?.buffer === b && b.pt === pt && b.ver === ver && !E.pendingKeys
      && !E.mini && !E.corfu && truthy(L.get('ai-inline-automatic'))) triggerInline(false);
  }, Math.max(INLINE_DEBOUNCE, lastInlineSend + INLINE_INTERVAL - performance.now()));
}
Ed.onFrameEvent(({ type, frame, buffer }) => {
  if (type === 'point' || type === 'blur') {
    inlineEpoch++;
    if (inline?.frame === frame && (type === 'blur' || !inlinePlace(inline))) dropInline();
  } else if (type === 'edited' && inline?.buffer === buffer && !inlinePlace(inline)) dropInline();
});
function inlineSlice(text: string, part: InlinePart) {
  if (part === 'all') return text;
  if (part === 'line') { const end = text.indexOf('\n'); return end < 0 ? text : text.slice(0, end + 1); }
  let at = 0, word = false;
  for (const ch of text) {
    if (truthy(L.call('word-char?', [L.mkchar(ch)]))) word = true;
    else if (word) break;
    at += ch.length;
  }
  return text.slice(0, at);
}
function acceptInline(part: SchemeValue) {
  const name = part instanceof Sym ? part.name : typeof part === 'string' ? part : '';
  if (name !== 'all' && name !== 'line' && name !== 'word') return signal('user-error', 'ai-inline-accept!: expected all, line or word');
  if (inline?.item && inlineVisible(inline) && inline.item.text.length > inline.offset) {
    inline.accepting = name;
    driveInline();
  }
  return false;
}
function sendInlineAccept(p: InlinePending) {
  const part = p.accepting!, b = p.buffer, item = p.item!, offset = p.offset, revision = p.revision;
  p.accepting = undefined;
  if (!inlineVisible(p)) return;
  const slice = inlineSlice(item.text.slice(offset), part);
  if (!slice) return;
  void inlineCall('ai-inline-accept', b, [p.ticket, item.id, offset, slice, part, inlineVersion(b)]).then(r => {
    if (inline !== p || !inlineVisible(p) || p.offset !== offset || p.revision !== revision || !p.item?.text.startsWith(slice, offset)) return;
    if (r.error || typeof r.value === 'string') { Ed.message(r.error?.report ?? String(r.value)); return; }
    if (r.value !== true) return;
    Ed.runCallback(() => {
      inlineInsertion = b;
      try { Ed.insertText(b, slice); } finally { inlineInsertion = null; }
      if (part === 'all') dropInline();
    });
  }).catch(Ed.reportError);
}
L.CMD('ai-inline-complete', '', '', 'Request an inline completion from the editor owner’s default controller.', () => { triggerInline(true); return false; });
L.CMD('ai-inline-dismiss', '', '', 'Dismiss the inline preview and cancel its request.', () => { clearInlineTimer(); dropInline(); return false; });
L.D('ai-inline-accept!', 'part', 'Accept all, line or word of the current frame’s inline item, after its hook allows it.', ([part]: SchemeValue[]) => acceptInline(part));
for (const part of ['all', 'line', 'word'] as const)
  L.CMD(part === 'all' ? 'ai-inline-accept' : `ai-inline-accept-${part}`, '', '', `Accept ${part} from the inline preview.`, () => acceptInline(part));

/* ---------- served-mode boot (R4.11, R4.12, R9.1) ---------- */
function memoryStorage(): EdHostStorage {
  const map = new Map<string, string>();
  return { get: k => (map.has(k) ? map.get(k)! : null), set: (k, v) => { map.set(k, String(v)); return true; }, remove: k => { map.delete(k); }, keys: () => [...map.keys()], iterKeys: () => map.keys() };
}
/* A server-only stub must be callable (and signal with its hint) without fetching help. */
const SERVER_DOC_SUFFIX = '(runs in edwind only)';
let undocumentedStubs: Map<string, SchemeProcedure> | undefined;
let loadingDocs: Promise<void> | undefined;
function defineStubs(entries: SyncBootstrapReadyMsg['stubs']) {
  const stubs = new Map<string, SchemeProcedure>();
  for (const [name, args] of entries) {
    if (L.get(name) !== undefined) continue;
    const f = L.D<SchemeProcedure>(name, args, SERVER_DOC_SUFFIX, () => signal('server-only', name, `runs in edwind, not in this frame: use edwinclient -e, or declare the command (:where 'server)`));
    f.where = 'server'; stubs.set(name, f);
  }
  if (stubs.size) undocumentedStubs = stubs;
}
function loadPrimitiveDocs(f: SchemeProcedure) {
  if (!undocumentedStubs || undocumentedStubs.get(f.procName ?? '') !== f || f.doc !== SERVER_DOC_SUFFIX) return;
  if (!loadingDocs) loadingDocs = call({ cmd: 'primitive-docs', ctx: {} }).then(r => {
    if (!Array.isArray(r.value)) return; // offline: a later help or completion can try again
    for (const [name, doc] of r.value as [string, string][]) {
      const stub = undocumentedStubs!.get(name);
      if (stub?.doc === SERVER_DOC_SUFFIX && doc) stub.doc = `${doc} ${SERVER_DOC_SUFFIX}`;
    }
    undocumentedStubs = undefined;
    H.loadPrimitiveDocs = undefined;
    Ed.scheduleRender();
  }).finally(() => { loadingDocs = undefined; });
  return loadingDocs;
}
function applyUserInit({ userInit: text, userInitError }: SyncBootstrapInitMsg) {
  if (!bootstrap || initApplied) return;
  initApplied = true;
  if (sync.welcome?.caps.agentHub) Ed.installAgentSessions(sync.welcome.caps.agentHub.steer === true);
  if (userInitError) { Ed.message(`Cannot read ~/.config/edwin/init.scm: ${userInitError}`); return; }
  /* A served init is daemon-supplied like the image: it cannot start a local process (R16.15). */
  if (text?.trim()) {
    Ed.proc.replay(() => {
      try { for (const f of L.readAll(text, '~/.config/edwin/init.scm')) { L.resetOps(); L.ev(f); } }
      catch (e) { Ed.message(`Error in ~/.config/edwin/init.scm: ${Ed.errorText(e)}`); }
    });
  }
}
function finishBootstrap(msg: SyncBootstrapReadyMsg) {
  if (!bootstrap) return;
  defineStubs(msg.stubs);
  if (undocumentedStubs) H.loadPrimitiveDocs = loadPrimitiveDocs;
  L.set('wiki-candidates', listOf(msg.candidates));
  if (typeof msg.notesRoot === 'string') L.set('notes-directory', msg.notesRoot);
  const op = L.get('open-page'); if (typeof op === 'function') L.set('wiki-follow-function', op);
  L.set('resolve-ref-function', L.D('%sync-resolve-ref', 'address', 'The text an ((ADDRESS)) shows, from the server\'s notes index (R10.4): cached; #f while the answer is on its way.', ([a]: SchemeValue[]) => resolveRef(String(a))));
  const { deferScratchMode, resolve } = bootstrap; bootstrap = undefined;
  const ready = () => {
    Ed.applyInitialScratchOptions();
    if (!deferScratchMode) Ed.finishStartup();
    sync.ready = true; sync.emit('ready'); resolve();
  };
  /* A bundled bootstrap can finish in the same turn as replay. Let its process gate lift before
     publishing readiness so the frame's first local action does not run under that gate. */
  if (Ed.proc.replaying()) setTimeout(ready, 0); else ready();
}
/* The part of Ed.bootServed that needs neither a connection nor anything of this process: the desktop's attached frames
   have it in a startup snapshot. */
let frameBooted = false;
function bootFrame() {
  const notServer = L.D<SchemeProcedure>('%image-server?', '', '#f: this runtime is a frame (sync.js).', () => false); notServer.where = 'both';
  Ed.boot({ served: true, deferScratchMode: true });
  frameBooted = true;
  /* Microagent commands are edwind's (scm/microagent-commands.scm): they replace the page's own (ai.ts), which a served frame
     cannot use, having neither the artifact runtime nor a key in the browser (R12.2). */
  if (host.config('microagent-commands.scm') !== null) {
    try { L.evalText("(require 'microagent-commands)"); }
    catch (e) { const why = `Error in microagent-commands.scm: ${Ed.errorText(e)}`; Ed.bootErrors.push(why); Ed.message(why); }
  }
}
async function bootServed({ sources, transport, device, cid, pending, deferScratchMode = false }: NonNullable<Parameters<EdApi['bootServed']>[0]> = {}) {
  if (sync.booted) throw new Error('Ed.bootServed was already called');
  if (E.booted && !frameBooted) throw new Error('Ed.bootServed: Edwin has already booted alone');
  if (frameBooted && sources) throw new Error('Ed.bootServed: the frame has already booted from other sources');
  sync.booted = true;
  if (sources) { host.sources = sources; host.config = name => (Object.prototype.hasOwnProperty.call(sources, name) ? sources[name] : null); }
  /* R4.12: the browser's lmacs:file:* and edwin:* stores are not read in served mode. */
  if (host.kind === 'browser') { host.pageStorage = host.storage; host.storage = memoryStorage(); }
  if (!frameBooted) bootFrame();
  Ed.hooks.serverCommand = serverCommand;
  if (globalThis.EdSchemeDev) {
    globalThis.EdSchemeDev.remoteEvaluate = remoteEvaluate;
    globalThis.EdSchemeDev.remoteInterrupt = remoteInterrupt;
  }
  Ed.hooks.visit = visit;
  Ed.hooks.saveShared = (b, origin) => saveShared(b as SyncBuffer, origin);
  Ed.hooks.prepareReviewedSave = prepareReviewedSave;
  Ed.hooks.prepareSharedRevert = prepareSharedRevert;
  Ed.hooks.setSharedFileCoding = setSharedFileCoding;
  const captureLocal = Ed.hooks.captureCommandInput, bindLocal = Ed.hooks.bindDebuggerCommand;
  Ed.hooks.captureCommandInput = b => displayedStep(b) ?? captureLocal?.(b);
  Ed.hooks.bindDebuggerCommand = (def, b, event) => {
    const name = def instanceof Sym && threadKeys.has(def.name) ? def.name : globalThis.EdSchemeDev?.stopCommand(def);
    if (name && b.shared) return () => {
      if (name === 'inspector-run-explicit' && (!event?.keyboard || event.k !== 'x'))
        return signal('user-error', 'Use x on the warned inspector page');
      return serverCommand(name, undefined, E.current === b ? event : undefined);
    };
    return bindLocal?.(def, b, event);
  };
  const abortCommand = intern('debugger-abort-command'), kill = intern('kill-buffer'), killCurrent = intern('kill-current-buffer');
  const guardLocal = Ed.hooks.beforeKeyCommand;
  Ed.hooks.beforeKeyCommand = (def, b, origin) => {
    if (b.shared && (def === abortCommand || ((def === kill || def === killCurrent) && (origin as StepReceipt)?.kind !== 'inspector')))
      return () => checkStep(b, origin);
    return guardLocal?.(def, b, origin);
  };
  const localCloseGuard = Ed.hooks.captureCloseGuard, bindLocalClose = Ed.hooks.bindDebuggerClose;
  Ed.hooks.captureCloseGuard = b => {
    if (!liveTrace(b)) return localCloseGuard?.(b);
    const pause = displayedStep(b);
    return () => checkStep(b, pause);
  };
  Ed.hooks.bindDebuggerClose = (b, origin) => {
    const kind = (origin as StepReceipt | undefined)?.kind;
    const traceOrigin = origin && 'rid' in origin && 'stop' in origin && kind !== 'inspector' && kind !== 'threads';
    if (!liveTrace(b) && !traceOrigin) return bindLocalClose?.(b, origin);
    const pause = origin as StepReceipt | undefined, id = b.id as string;
    return { check: () => checkStep(b, pause),
      closed: traceOrigin && pause !== noReceipt && pause?.kind !== 'saved' ? () => abortDisplay(id, pause!) : undefined };
  };
  Ed.hooks.killShared = b => closeBuffer(b as SyncBuffer);
  if (pending) {
    // Older frames exported only the OT queues. Preserve them as local drafts; never
    // resubmit an ambiguous inflight edit under a fresh writer identity.
    const transfer = pending as SyncTransfer;
    if (Array.isArray(pending)) {
      importPending(pending);
      for (const b of sync.buffers.values()) { offlineCopy(b, 'no-writer', 'no writer credential'); discardPending(b); b.sver = -1; }
    } else if (transfer.writer && transfer.resume && Number.isSafeInteger(transfer.guardHigh) && transfer.guardHigh >= 0) {
      sync.cid = transfer.writer; resumeCredential = transfer.resume; guardHigh = transfer.guardHigh; groupCount = transfer.groups || 0;
      importPending(transfer.buffers);
    }
  }
  const { promise } = bootstrap = { ...Promise.withResolvers<void>(), deferScratchMode };
  // bootstrap rejects independently (including errors after the first welcome).
  void start({ transport, device, cid })!.catch(() => {});
  await promise;
  return sync as SyncClient & EdSyncApi;
}
async function refreshCandidates() {
  const r = await call({ cmd: 'capf-candidates', args: [{ kind: 'wiki' }] });
  if (r && Array.isArray(r.value)) L.set('wiki-candidates', listOf(r.value.map(String)));
  return r;
}
/* ((references)) to pages that are not open resolve on the server (markdown-resolve-ref there reads the notes
   index); the answer is cached by address and the display cache is invalidated when it lands. */
const refs = new Map<string, { pending: boolean; text: string | false }>(); let refGen = 0;
function resolveRef(addr: string) {
  const c = refs.get(addr);
  if (c) return c.pending ? false : c.text;
  refs.set(addr, { pending: true, text: false });
  if (refs.size > 2000) for (const k of [...refs.keys()].slice(0, 1000)) refs.delete(k);
  call({ form: `(markdown-resolve-ref ${JSON.stringify(addr)})`, ctx: {} }).then(r => {
    let text: string | false = false;
    if (!r.error && typeof r.value === 'string') { try { const v = L.read(r.value); if (typeof v === 'string') text = v; } catch (e) { /* not a string */ } }
    refs.set(addr, { pending: false, text });
    L.set('notes-generation', BigInt(-(++refGen)));   // a new cache key for markdown-mode's display cache
    Ed.scheduleRender();
  });
  return false;
}
/* Unsent edits across a runtime reload (R7.19, R6.10): exportPending() before, pending: in bootServed after. */
function exportPending() {
  const out: SyncPending[] = [];
  for (const b of sync.buffers.values()) if (b.inflight || b.queue.length) out.push({ buf: b.id, sver: b.sver, incarnation: b.sync.incarnation, sverText: String(b.sync.sverText), seq: ordinarySeq, inflight: b.inflight, queue: b.queue, begun: begunGroup(b) });
  return out.length && sync.cid && resumeCredential
    ? { buffers: out, writer: sync.cid, resume: resumeCredential, guardHigh, groups: groupCount } satisfies SyncTransfer
    : out;
}
/* The undo group that edwind has a part of while the rest waits here. */
function begunGroup(b: SyncBuffer) {
  for (const { key, from } of b.sync.pendingGroups.values()) if (from !== null) return key;
  const { begun } = b.sync;
  if (begun !== undefined && (b.inflight?.undo.g === begun || b.queue.some(q => q.undo.g === begun))) return begun;
}
/* BEGUN, whose first edits this replica no longer has, is left out: a part is no step, and edwind undoes the whole. */
function restorePendingGroups(b: SyncBuffer, begun?: SharedGroup['key']) {
  const { inflight, queue } = b;
  b.sync.begun = begun;
  for (const batch of inflight ? [inflight, ...queue] : queue) {
    const { g } = batch.undo;
    if (typeof g === 'number') groupCount = Math.max(groupCount, g);
    if (g !== begun) recordShared(b, g);
  }
}
function importPending(list: (SyncPending | null)[]) {
  for (const p of list) {
    if (!p || typeof p.buf !== 'string') continue;
    open(p.buf).catch(() => {});
    const b = sync.buffers.get(p.buf); if (!b) continue;
    const s = b.sync;
    const acknowledged = String(p.sverText || '');
    s.sverText = acknowledged; b.sver = Number.isInteger(p.sver) ? p.sver : -1;
    ordinarySeq = Math.max(ordinarySeq, p.seq || 0);
    s.incarnation = p.incarnation;
    b.inflight = p.inflight || null; b.queue = Array.isArray(p.queue) ? p.queue : [];
    let text = acknowledged; if (b.inflight) text = OT.apply(text, b.inflight.ops); for (const q of b.queue) text = OT.apply(text, q.ops);
    installReplicaText(b, text);
    b.readOnly = false;
    restorePendingGroups(b, p.begun);
  }
}

Ed.sync = Object.assign(sync, { start, open, openInNewDirectory, visit, close: closeBuffer, shutdown: close, call, waitForQueuedEdits,
  save, prepareSaveAs, prepareProjectionSave, saveProjection, revert, setFileCoding, anchorAdd, anchorRemove, refreshCandidates, exportPending, fromJSON, writerColor, writerLabel });
Ed.bootFrame = bootFrame;
Ed.bootServed = bootServed;
})();
