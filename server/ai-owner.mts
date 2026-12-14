// AI jobs run on the editor owner. Frame I/O and file identity belong to that host.
import type { Ed, EdBuffer, Lisp, Log, SchemeValue } from './main.mts';
import type { CallCtx, CallResult, WireMessage } from './proto.mts';
import type { SchemeGen, ThreadOptions } from './threads.mts';
import type { Models } from './models.mts';
import type { ExternalReview, installAiExternal } from './ai-external.mts';
import type { LegacyChat } from './ai-import.mts';
import type { BrainMemoryAdapter } from './ai-brain-memory.mts';

export type AiModels = Pick<Models, 'backendNamed' | 'infillBackend' | 'resolve' | 'singleRoundG' | 'infillG'>;
export type AiBuffer = { id: string; ed: EdBuffer; file: string | null; ver: number; readOnly: unknown };
export interface AiClient {
  /** Who edwind authenticated the connection as; native Edwin has none. */
  principal?: string;
  kind: string | null;
  closed: boolean;
  device: string | null;
  buffers: { has(buffer: AiBuffer): boolean };
  send(message: WireMessage): unknown;
}
export interface AiFrame {
  id: number;
  closed: boolean;
  client: AiClient;
  onClose(fn: () => void): () => void;
}
export interface AiThread {
  client: AiClient | null;
  frame: AiFrame | null;
  rid: string | null;
  ts: { unwinding: boolean };
  done: Promise<SchemeValue>;
  ask: unknown;
  kill(): unknown;
  interrupt(condition: SchemeValue): unknown;
  takePromptedText(text: string): boolean;
}
export type AiThreadOptions = Pick<ThreadOptions, 'name' | 'buffer' | 'by' | 'debugOnError'> & { client?: AiClient };
export type FileIdentity = { file: string; key: string };
export interface AiOwner {
  Ed: Ed;
  L: Lisp;
  log: Log;
  threads: {
    readonly current: AiThread | null;
    spawn(body: (thread: AiThread) => SchemeGen, options: AiThreadOptions): AiThread;
    askReview(thread: AiThread, kind: string, prompt: string, preview: string, launch?: Extract<ExternalReview, { kind: 'ai-launch' }>['launch']): SchemeGen;
  };
  files: {
    identity(path: string, directory: boolean): FileIdentity | null;
    config: string | undefined;
    protected(path: string): boolean;
    checkNamed(path: string): void;
    canonical(path: string): string;
    absolute(path: string): boolean;
    resolve(path: string): string;
    /** Slash-separated path under root, or null for the root itself or an outside path. */
    relative(path: string, root: string): string | null;
  };
  recipient(endpoint: string): string | null;
  isLoopback(endpoint: string): boolean;
  sha256(text: string): string;
  randomUUID(): string;
  buffers: {
    ofEd(buffer: EdBuffer): AiBuffer | undefined | null;
    live(id: string): AiBuffer | undefined | null;
    createChat(id: string, name: string, text: string, owner?: string): EdBuffer;
    editChat(buffer: EdBuffer, start: number, remove: number, text: string): void;
    mayExport(client: AiClient, buffer: EdBuffer): boolean;
    onKilled(listener: (buffer: EdBuffer) => void): void;
    flush(buffer: EdBuffer): Promise<unknown> | null;
  };
  defineCommand(name: string, call: (client: AiClient, args: unknown[], ctx: CallCtx, buffer: string | undefined) => CallResult | Promise<CallResult>): void;
  onMessage(name: string, handle: (client: AiClient, message: WireMessage) => void): void;
  onDisconnect(fn: (client: AiClient) => void): void;
  conditionOf(error: unknown): NonNullable<CallResult['error']>;
  readPiChat?(name: string): LegacyChat;
  brainMemory?: BrainMemoryAdapter;
  installExternal?(api: Parameters<typeof installAiExternal>[1]): ReturnType<typeof installAiExternal>;
}

export function byteLength(text: string): number {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    if (c < 0x800) { bytes++; continue; }
    bytes += 2;
    if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
  }
  return bytes;
}
