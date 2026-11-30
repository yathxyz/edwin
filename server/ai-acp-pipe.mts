// The daemon relays text to and from an attached native frame, but never starts the process.
import { randomBytes } from 'node:crypto';
import type { ExternalTransport, Pipe, PipeExit } from './ai-external.mts';
import type { Server } from './main.mts';
import type { WireMessage } from './proto.mts';
import type { Client, EditorFrame } from './session.mts';

const MAX_PIPES = 8;
const REVIEW_MS = 120_000, OPEN_MS = 5_000, ACK_MS = 5_000;
const RUN_MS = { acp: 30 * 60_000, program: 30_000 };
// The same wire limits apply in src/sync.ts. At most one chunk per direction waits for an ack.
const CHUNK_UNITS = 16 << 10, CHUNK_BYTES = 3 * CHUNK_UNITS;
const STDOUT_MAX = 1 << 20, INPUT_PENDING_MAX = 1 << 20, INPUT_MAX = 8 << 20;
const EXIT_REASONS = new Set(['not-approved', 'launch-changed', 'launch-failed', 'timeout', 'output-limit', 'output-invalid',
  'input-limit', 'input-closed', 'input-changed', 'disconnected', 'frame-closed', 'bad-frame']);

class Relay implements Pipe {
  readonly review: Pipe['review'];
  private readonly client: Client;
  private readonly forget: () => void;
  private readonly ended = Promise.withResolvers<PipeExit>();
  readonly exit = this.ended.promise;
  private opening?: PromiseWithResolvers<void>;
  private state: 'prepared' | 'opening' | 'open' | 'ended' = 'prepared';
  private timer: NodeJS.Timeout;
  private reason: string | null = null;
  private output: string[] = [];
  private outputBytes = 0;
  private readers: ((text: string | null) => void)[] = [];
  private input: string[] = [];
  private inputBytes = 0;
  private pendingBytes = 0;
  private writingBytes = 0;
  private ack?: NodeJS.Timeout;
  private eof = false;
  private sentEof = false;

  constructor(client: Client, launch: EdAiLaunch, forget: () => void) {
    this.client = client;
    this.forget = forget;
    const argv = [...launch.argv];
    Object.freeze(argv);
    this.review = Object.freeze({ id: randomBytes(16).toString('hex'), argv, cwd: launch.cwd, recipient: launch.recipient, mode: launch.mode });
    this.timer = setTimeout(() => this.abort('review-timeout'), REVIEW_MS).unref();
  }
  private send(phase: string, text?: string) {
    if (this.client.closed) return false;
    const msg = { t: 'ai.proc', id: this.review.id, phase };
    try {
      if (text === undefined) this.client.send(msg);
      else this.client.sendBulkish({ ...msg, text });
    } catch { return false; }
    return !this.client.closed;
  }
  private setTimer(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.abort('timeout'), ms).unref();
  }
  start() {
    if (this.opening) return this.opening.promise;
    if (this.state !== 'prepared') return Promise.reject(new Error(`Local AI process unavailable (${this.reason ?? 'closed'})`));
    this.opening = Promise.withResolvers<void>();
    this.state = 'opening';
    this.setTimer(OPEN_MS);
    if (!this.send('launch')) this.abort('disconnected', false);
    return this.opening.promise;
  }
  write(text: string) {
    if (this.state !== 'open' || this.eof) throw new Error('Local AI process input is closed');
    const bytes = Buffer.byteLength(text);
    if (!bytes) return;
    if (bytes > INPUT_PENDING_MAX - this.pendingBytes || bytes > INPUT_MAX - this.inputBytes) {
      this.abort('input-limit');
      throw new Error('Local AI process input limit exceeded');
    }
    if (/\p{Cs}/u.test(text)) {
      this.abort('input-invalid');
      throw new Error('Local AI process input is not UTF-8 text');
    }
    this.inputBytes += bytes;
    this.pendingBytes += bytes;
    for (let start = 0; start < text.length;) {
      const tail = this.input.at(-1), room = CHUNK_UNITS - (tail?.length ?? 0);
      let end = Math.min(start + (room > 1 ? room : CHUNK_UNITS), text.length);
      const last = text.charCodeAt(end - 1), next = text.charCodeAt(end);
      if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
      const chunk = text.slice(start, end);
      if (tail !== undefined && room > 1) this.input[this.input.length - 1] = tail + chunk;
      else this.input.push(chunk);
      start = end;
    }
    this.pumpInput();
  }
  closeStdin() {
    if (this.state !== 'open') return;
    this.eof = true;
    this.pumpInput();
  }
  private pumpInput() {
    if (this.state !== 'open' || this.writingBytes) return;
    const text = this.input.shift();
    if (text !== undefined) {
      this.writingBytes = Buffer.byteLength(text);
      this.ack = setTimeout(() => this.abort('timeout'), ACK_MS).unref();
      if (!this.send('write', text)) this.abort('disconnected', false);
    } else if (this.eof && !this.sentEof) {
      this.sentEof = true;
      if (!this.send('eof')) this.abort('disconnected', false);
    }
  }
  next() {
    const buffered = this.output.shift();
    if (buffered !== undefined || this.state === 'ended') return Promise.resolve(buffered ?? null);
    return new Promise<string | null>(resolve => { this.readers.push(resolve); });
  }
  receive(msg: WireMessage) {
    if (this.state === 'prepared' || this.state === 'ended') return;
    switch (msg.phase) {
      case 'opened':
        if (this.state !== 'opening') break;
        this.state = 'open';
        this.setTimer(RUN_MS[this.review.mode] + OPEN_MS);
        this.opening!.resolve();
        return;
      case 'out': {
        if (this.state !== 'open' || typeof msg.text !== 'string' || !msg.text || msg.text.length > CHUNK_UNITS || /\p{Cs}/u.test(msg.text)) break;
        const bytes = Buffer.byteLength(msg.text);
        if (bytes > CHUNK_BYTES || bytes > STDOUT_MAX - this.outputBytes) return this.abort('output-limit');
        this.outputBytes += bytes;
        const read = this.readers.shift();
        if (read) read(msg.text);
        else {
          const tail = this.output.at(-1);
          if (tail !== undefined && tail.length + msg.text.length <= CHUNK_UNITS) this.output[this.output.length - 1] = tail + msg.text;
          else this.output.push(msg.text);
        }
        if (!this.send('read')) this.abort('disconnected', false);
        return;
      }
      case 'written':
        if (this.state !== 'open' || !this.writingBytes) break;
        clearTimeout(this.ack);
        this.ack = undefined;
        this.pendingBytes -= this.writingBytes;
        this.writingBytes = 0;
        this.pumpInput();
        return;
      case 'exit': {
        const { code, signal, reason } = msg;
        if (code !== null && (typeof code !== 'number' || !Number.isSafeInteger(code))) break;
        if (signal !== null && (typeof signal !== 'string' || !/^[A-Z0-9]{1,16}$/.test(signal))) break;
        if (reason !== null && (typeof reason !== 'string' || !EXIT_REASONS.has(reason))) break;
        this.finish({ code, signal, reason });
        return;
      }
    }
    this.abort('bad-frame');
  }
  private finish(status: PipeExit) {
    this.state = 'ended';
    this.reason = status.reason;
    clearTimeout(this.timer);
    clearTimeout(this.ack);
    this.forget();
    this.opening?.reject(new Error(`Local AI process unavailable (${status.reason ?? 'exited before opening'})`));
    this.input = [];
    for (const read of this.readers) read(null);
    this.readers = [];
    this.ended.resolve(status);
  }
  abort(reason: string, notify = true) {
    if (this.state === 'ended') return;
    this.output = [];
    this.finish({ code: null, signal: null, reason });
    if (notify) this.send('close');
  }
  close() { this.abort('closed'); }
}

export function installAcpPipe(server: Server): ExternalTransport {
  const active = new Map<Client, Map<string, Relay>>();
  server.onMessage('ai.proc', (client, msg) => {
    if (typeof msg.id === 'string') active.get(client)?.get(msg.id)?.receive(msg);
  });
  server.onDisconnect(client => {
    for (const relay of active.get(client)?.values() ?? []) relay.abort('disconnected', false);
  });
  return {
    available(frame) { return (frame as EditorFrame).client.caps.aiProcess === true; },
    unavailable: 'External AI requires a live attached desktop frame with local process support for reviewed ACP launches. Connect locally with `edwinclient`; browser and SSH frames cannot launch these processes.',
    recipient(input) {
      try {
        const url = new URL(input);
        if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash) return url.href;
      } catch { /* malformed URL */ }
      return null;
    },
    prepare(frame, launch) {
      const client = (frame as EditorFrame).client;
      if (client.closed || client.kind !== 'frame' || client.caps.aiProcess !== true)
        throw new Error('Local AI processes require an attached native frame with process support');
      let pipes = active.get(client);
      if (pipes && pipes.size >= MAX_PIPES) throw new Error('Too many local AI processes for this frame');
      if (!pipes) active.set(client, pipes = new Map());
      const own = pipes;
      const relay = new Relay(client, launch, () => {
        own.delete(relay.review.id);
        if (!own.size) active.delete(client);
      });
      own.set(relay.review.id, relay);
      return relay;
    },
  };
}
