// The edit protocol's framing and shapes (spec §7.1, §7.8): newline-delimited JSON with `t`, lines no
// longer than MAX_LINE, requests with a `rid` of at most 64 bytes, and the error codes.
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import type { EditorFrame } from './session.mts';

export const PROTO = 1;
/* The longest line of edit.sock: 16 MiB, newline excluded. */
export const MAX_LINE = 16 * 1024 * 1024;
export const RID_MAX = 64;
/* Bulk payloads go in pieces of this size (R14.14). */
export const CHUNK = 1024 * 1024;
/* Queued edits, sel and msg frames a client may hold before it is dropped (R14.14). */
export const CLIENT_QUEUE_CAP: number = createRequire(import.meta.url)('../src/ot.ts').editWireBytes;
export const PING_EVERY_MS = 20000;
export const HELLO_TIMEOUT_MS = 5000;
export const SEL_PER_SECOND = 20;

/* The error codes of §7.8. */
export const CODES = ['bad_request', 'too_large', 'bad_id', 'no_buffer', 'not_text', 'bad_edit', 'stale_base', 'read_only', 'recovery_required', 'refused_path', 'slow_client', 'proto', 'shutting_down', 'writer_replaced'] as const;
export type ErrorCode = typeof CODES[number];

/* Fields an error frame carries besides code and msg (buf, seq, …). */
export type ErrorExtra = Record<string, unknown>;

export class ProtoError extends Error {
  declare code: ErrorCode;
  declare extra: ErrorExtra;
  constructor(code: ErrorCode, msg: string, extra?: ErrorExtra) { super(msg); this.code = code; this.extra = extra || {}; }
}
export const bad = (msg: string, extra?: ErrorExtra): ProtoError => new ProtoError('bad_request', msg, extra);

/* Encode one message as a line. */
export const encode = (obj: unknown): string => JSON.stringify(obj) + '\n';

/* Split a byte stream into lines, each at most MAX_LINE bytes. onLine(text) gets each complete line;
   onTooLong() fires once for a line past the limit, whose bytes are then skipped up to its newline. */
const wireDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export class LineReader {
  declare onLine: (line: string, wireBytes: number) => void;
  declare onTooLong: () => void;
  declare onInvalid: () => void;
  declare max: number;
  declare parts: Buffer[];
  declare size: number;
  declare skipping: boolean;
  constructor(onLine: (line: string, wireBytes: number) => void, onTooLong: () => void, onInvalid: () => void, max = MAX_LINE) { this.onLine = onLine; this.onTooLong = onTooLong; this.onInvalid = onInvalid; this.max = max; this.parts = []; this.size = 0; this.skipping = false; }
  push(chunk: Buffer) {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl < 0) {
        const rest = chunk.subarray(start);
        if (this.skipping) return;
        if (this.size + rest.length > this.max) { this.skipping = true; this.parts = []; this.size = 0; this.onTooLong(); return; }
        if (rest.length) { this.parts.push(rest); this.size += rest.length; }
        return;
      }
      if (this.skipping) { this.skipping = false; start = nl + 1; continue; }
      const piece = chunk.subarray(start, nl);
      if (this.size + piece.length > this.max) { this.parts = []; this.size = 0; this.onTooLong(); start = nl + 1; continue; }
      const line = this.parts.length ? Buffer.concat([...this.parts, piece]) : piece;
      this.parts = []; this.size = 0;
      let text: string;
      try { text = wireDecoder.decode(line); } catch { this.onInvalid(); start = nl + 1; continue; }
      this.onLine(text, line.length + 1);
      start = nl + 1;
    }
  }
}

/* ---------- field checks ---------- */
export const isObj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
export function str(msg: WireFields, k: string, opt?: false): string;
export function str(msg: WireFields, k: string, opt: true): string | undefined;
export function str(msg: WireFields, k: string, opt?: boolean): string | undefined {
  const v = msg[k];
  if (v === undefined || v === null) { if (opt) return undefined; throw bad(`${k} is required`); }
  if (typeof v !== 'string') throw bad(`${k} must be a string`);
  return v;
}
export function int(msg: WireFields, k: string, opt?: false): number;
export function int(msg: WireFields, k: string, opt: true): number | undefined;
export function int(msg: WireFields, k: string, opt?: boolean): number | undefined {
  const v = msg[k];
  if (v === undefined || v === null) { if (opt) return undefined; throw bad(`${k} is required`); }
  if (!Number.isInteger(v) || (v as number) < 0) throw bad(`${k} must be a non-negative integer`);
  return v as number;
}
export function rid(msg: WireFields): string | undefined {
  const r = msg.rid;
  if (r === undefined || r === null) return undefined;
  if (typeof r !== 'string' || Buffer.byteLength(r) > RID_MAX) throw bad(`rid must be a string of at most ${RID_MAX} bytes`);
  return r;
}
/* ops: an array of [pos, del, ins] (R7.5); the content is checked against the text later. */
export function ops(msg: WireFields): Op[] {
  const o: unknown = msg.ops;
  if (!Array.isArray(o)) throw bad('ops must be an array');
  for (const op of o as unknown[]) if (!Array.isArray(op) || op.length !== 3 || !Number.isInteger(op[0]) || op[0] < 0 || typeof op[1] !== 'string' || typeof op[2] !== 'string') throw bad('an op is [pos, del, ins]');
  return o as Op[];
}
/* undo: {g, of?, re?}, all strings or integers (R6.15): the group, the group it undoes, or the undo it takes back. */
export function undo(msg: WireFields): Undo | undefined {
  const u = msg.undo;
  if (u === undefined || u === null) return undefined;
  if (!isObj(u)) throw bad('undo must be an object');
  const ok = (v: unknown): v is string | number => typeof v === 'string' ? Buffer.byteLength(v) <= 64 : Number.isInteger(v);
  if (!ok(u.g)) throw bad('undo.g must be a string or an integer');
  const out: Undo = { g: u.g };
  for (const k of ['of', 're'] as const) {
    const v = u[k];
    if (v === undefined || v === null) continue;
    if (!ok(v)) throw bad(`undo.${k} must be a string or an integer`);
    out[k] = v;
  }
  return out;
}

/* ---------- message types (§7) ---------- */
/* A decoded line: an object with t whose other fields are still unchecked (the field checks above read them). */
export type WireFields = Record<string, unknown>;
export interface WireMessage { t: string; [k: string]: unknown }

/* An op [pos, del, ins] (R7.5) and an undo group (R6.15). */
export type Op = [pos: number, del: string, ins: string];
export interface Undo { g: string | number; of?: string | number; re?: string | number }

/* Attribution (§7.9, R13.2): a client (frame, cli, web), the disk, the server (a thread) or an agent. */
export type ByKind = 'frame' | 'cli' | 'web' | 'disk' | 'server' | 'agent';
export interface By {
  kind: ByKind;
  cid?: string | null;
  device?: string | null;
  session?: string;
  thread?: string;
  agent?: string;
  tab?: unknown; // a web tab id as the client sent it
}
export type ClientKind = 'frame' | 'cli' | 'web';

/* The result object of call (§7.4): a value, or the error of a condition; msg is the echo area, out the
   output port. */
export interface Condition { condition: string; report: string; restarts: unknown[]; backtrace: string[]; currentBody?: string; unknownOutcome?: true; status?: number; review?: number }
export type CallResult =
  | { value: unknown; error?: never; msg?: string; out?: string }
  | { error: Condition; value?: never; msg?: string; out?: string };
// The receipt's historical `rid` field is an opaque host evaluation id, not an RPC request id.
export interface DebugStopReceipt { rid: string; stop: string }
/* ctx of call (§7.4): the client's object with the request's rid added. */
export interface CallCtx { rid?: string; wait?: unknown; editorFrame?: EditorFrame | null; debugStop?: DebugStopReceipt; [k: string]: unknown }
/* Source origins for live editor evaluation (one-based line, zero-based UTF-16 column). */
type SchemeSourceBinding = { token: number; owner: string };
export interface SchemeLocation { file: string | null; line: number; col?: number; end?: number; binding?: SchemeSourceBinding }
export interface SchemeEvaluation { source?: SchemeLocation; step?: boolean; repl?: boolean }

/* A buffer's meta (§7.3), as SBuf.meta() builds it. */
export interface WireAnchor { id: string; pos: number; label?: string }
export interface Meta {
  incarnation?: string;
  file: string | null;
  mode: string;
  modified: boolean;
  readOnly: string | boolean;
  saved: number;
  diskChanged: 'conflict' | 'deleted' | string | null;
  eol: 'lf' | 'crlf';
  fileFormat: EdFileFormat | null;
  fileIdentity?: string | null;
  anchors: WireAnchor[];
  textFaces?: [start: number, end: number, face: string][];
  locals: Record<string, unknown>;
  ver: number;
}

/* Client → server. */
export interface HelloMsg { t: 'hello'; proto: number; cid: string; writer?: string; resume?: string; kind: ClientKind; device?: string; session?: string; caps?: Record<string, unknown>; client?: string }
export interface PingMsg { t: 'ping'; rid?: string }
export interface PongMsg { t: 'pong'; rid?: string }
/* h: the hash of the text at `since`, which lets a restarted edwind replay for a frame that knows the old incarnation. */
export interface OpenMsg { t: 'open'; rid?: string; buf: string; since?: number; incarnation?: string; h?: number; create?: boolean }
export interface CloseMsg { t: 'close'; buf: string }
export interface EditMsg { t: 'edit'; buf: string; base: number; seq: number; ops: Op[]; undo?: Undo }
/* rid is a positive, strictly increasing safe integer encoded as a canonical decimal string. */
export interface GuardedEditMsg { t: 'guarded-edit'; rid: string; buf: string; incarnation: string; base: number; ops: Op[]; undo: Undo }
export interface SelMsg { t: 'sel'; buf: string; ranges: unknown[] }
export interface SaveMsg { t: 'save' | 'revert' | 'set-file-coding'; rid?: string; buf: string; coding?: EdFileCoding }
export type ReviewSaveMsg = { t: 'review-save'; frame: number; rid: string; buf: string; base: number } &
  ({ action?: undefined } | { action: 'overwrite' | 'revert'; permit: string });
export interface ReviewRevertMsg { t: 'review-revert'; frame: number; rid: string; buf: string; file: string; incarnation: string; base: number; coding?: EdFileCoding; permit?: string }
export interface CallMsg { t: 'call'; rid: string; frame?: number; cmd?: string; form?: string; args?: unknown[]; ctx?: Record<string, unknown>; buf?: string; evaluation?: SchemeEvaluation }
export interface ImageQueryMsg { t: 'image?'; rid?: string; from: number }
export interface ThreadsLeaveMsg { t: 'threads-leave'; buf: string; stop: string }
export type ClientMessage = HelloMsg | PingMsg | PongMsg | OpenMsg | CloseMsg | EditMsg | GuardedEditMsg | SelMsg | SaveMsg | ReviewSaveMsg | ReviewRevertMsg | CallMsg | ImageQueryMsg | ThreadsLeaveMsg;

/* Server → client. */
export interface WelcomeMsg { t: 'welcome'; proto: number; writer: string; resume: string; sourceOwner?: string; build: string; boot: string; imageEpoch: string; gen: number; caps: Record<string, unknown> }
export interface BootstrapInitMsg { t: 'bootstrap-init'; userInit: string | null; userInitError?: string }
export interface BootstrapReadyMsg { t: 'bootstrap-ready'; stubs: [string, string][]; candidates: string[]; notesRoot: string | null }
export interface ErrorMsg { t: 'error'; code: ErrorCode; msg: string; rid?: string; buf?: string; seq?: number; [k: string]: unknown }
export type ResultMsg = { t: 'result'; rid?: string } & ({ value: unknown; error?: never; msg?: string; out?: string } | { error: Condition; value?: never; msg?: string; out?: string });
/* continues: the frame's old incarnation, when this one was proved to go on from it. */
export interface OpenedMsg { t: 'opened'; rid?: string; buf: string; ver: number; incarnation?: string; continues?: string }
export interface SnapMsg { t: 'snap'; rid?: string; buf: string; ver: number; text: string; meta: Meta; more?: true }
export interface ChunkMsg { t: 'chunk'; rid?: string; buf: string; text: string; more: boolean }
export type MetaMsg = { t: 'meta'; buf: string } & Meta;
export interface MovedMsg { t: 'moved'; rid?: string; buf: string; to: string }
export interface KilledMsg { t: 'killed'; buf: string }
export interface AckMsg { t: 'ack'; buf: string; seq: number | null; ver: number; h?: number }
export interface EditsMsg { t: 'edits'; buf: string; ver: number; ops: Op[]; by: By; undo?: Undo & { ofCid?: string | null }; h?: number; guarded?: true }
export interface SelOutMsg { t: 'sel'; buf: string; by: By; ranges: unknown[] }
export interface EchoMsg { t: 'msg'; text: string; level: string; frame?: number }
export interface DisplayMsg {
  t: 'display'; buf: string; how: string; point?: number; rid?: string;
  // Only an owner's display carries a stop receipt; step displays omit kind.
  debugger?: 'condition' | 'saved' | 'step' | (DebugStopReceipt & { kind?: 'condition' | 'saved' | 'inspector' | 'threads' });
}
export interface ImageMsg { t: 'image'; gen: number; forms: string[] }
export interface VarMsg { t: 'var'; name: string; value: unknown }
export interface NotesMsg { t: 'notes'; gen: number }
/* A task changed in brain (brain.mts, brain-tasks-follow): that one did, and nothing of which or how. */
export interface TasksMsg { t: 'tasks' }
export interface AskMsg { t: 'ask'; rid: string; kind: string; prompt: string; init?: unknown; table?: unknown; preview?: string }
export interface SchemeOutputMsg { t: 'scheme-output'; rid: string; text: string }
// `rid` correlates an RPC when there is one. `stop` correlates notifications, not authority.
export interface SchemeStopMsg { t: 'scheme-stop'; evaluation: string; rid?: string; stopped: boolean; loc: SchemeLocation | null; buf: string; stop: string }
export type SchemeSourceMsg = { t: 'scheme-source'; loc: SchemeLocation; checked: true; frame?: number }
  | { t: 'scheme-definition'; loc: SchemeLocation };
export type ServerMessage = WelcomeMsg | BootstrapInitMsg | BootstrapReadyMsg | ErrorMsg | PingMsg | PongMsg | ResultMsg | OpenedMsg | SnapMsg | ChunkMsg | MetaMsg | MovedMsg | KilledMsg | AckMsg | EditsMsg | SelOutMsg | EchoMsg | DisplayMsg | ImageMsg | VarMsg | NotesMsg | TasksMsg | AskMsg | SchemeOutputMsg | SchemeStopMsg | SchemeSourceMsg;
/* What Client.send takes: a §7 message, or a module's own (sample.text, …). */
export type OutMessage = ServerMessage | WireMessage;
