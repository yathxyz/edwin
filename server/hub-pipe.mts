// An argv run over the hub's one PTY stream. Only the trusted adapter writes these ASCII lines;
// the program's two byte streams never reach the terminal unframed. A line may span pty.out events.
import { StringDecoder } from 'node:string_decoder';

export const PIPE_LIMIT = 4 << 20; // bytes per stream, like native/src/program.rs
export const PIPE_CHUNK = 16 << 10;
const MAX_LINE = 1 + 4 * Math.ceil(PIPE_CHUNK / 3) + 1; // tag, base64, optional CR
export type PipeStream = 'stdout' | 'stderr';
export type PipeResult = [number | false, string, string];

export class HubPipe {
  readonly done = Promise.withResolvers<PipeResult>();
  ended = false;
  private tail = '';
  private code: number | false | undefined;
  private readonly streams = { stdout: { bytes: 0, text: '', utf8: new StringDecoder('utf8') },
    stderr: { bytes: 0, text: '', utf8: new StringDecoder('utf8') } };
  readonly chunk?: (stream: PipeStream, text: string) => void;
  readonly error: (kind: string, message: string) => Error;
  private sendInput?: () => void;
  private readonly rawStdout?: Buffer[];
  constructor(error: HubPipe['error'], chunk?: HubPipe['chunk'], rawStdout?: Buffer[], sendInput?: () => void) {
    this.rawStdout = rawStdout; this.sendInput = sendInput;
    this.error = error; this.chunk = chunk;
    void this.done.promise.catch(() => {}); // output can race the spawn acknowledgement
  }
  fail(kind: string, message: string) {
    if (!this.ended) { this.ended = true; this.done.reject(this.error(kind, message)); }
  }
  private append(stream: PipeStream, text: string) {
    if (!text) return;
    this.streams[stream].text += text;
    this.chunk?.(stream, text);
  }
  feed(data: string) {
    for (let at = 0; at < data.length && !this.ended;) {
      const end = data.indexOf('\n', at), next = end < 0 ? data.length : end;
      if (this.tail.length + next - at > MAX_LINE) return this.fail('process-error', 'Invalid hub pipe frame (too long)');
      this.tail += data.slice(at, next);
      if (end < 0) return;
      const line = this.tail.endsWith('\r') ? this.tail.slice(0, -1) : this.tail;
      this.tail = ''; at = end + 1;
      if (this.code === undefined) {
        if (line === 'r' && this.sendInput) {
          // The adapter has disabled terminal echo and is ready for exactly the announced byte count.
          const send = this.sendInput; this.sendInput = undefined;
          try { send(); } catch { this.fail('hub-error', 'Could not deliver process input'); }
          continue;
        }
        if (!this.sendInput && /^x(?:-|\d{1,3})$/.test(line)) { this.code = line === 'x-' ? false : Number(line.slice(1)); continue; }
        if (line === 't') return this.fail('timeout', 'Process timed out');
        if (/^[oe!][A-Za-z0-9+/]+={0,2}$/.test(line) && (line.length - 1) % 4 === 0) {
          const bytes = Buffer.from(line.slice(1), 'base64');
          if (line[0] === '!') return this.fail('process-error', bytes.toString('utf8'));
          const stream = line[0] === 'o' ? 'stdout' : 'stderr', s = this.streams[stream];
          if ((s.bytes += bytes.length) > PIPE_LIMIT) return this.fail('process-error', 'Process output exceeds capture limit');
          if (stream === 'stdout' && this.rawStdout) this.rawStdout.push(bytes);
          else this.append(stream, s.utf8.write(bytes));
          continue;
        }
      }
      return this.fail('process-error', 'Invalid hub pipe frame; the hub must be able to run edwind’s Node and pipe adapter');
    }
  }
  finish(ok: boolean) {
    if (this.ended) return;
    if (!ok || this.tail || this.code === undefined) return this.fail('process-error', 'Hub pipe adapter exited without a complete result');
    this.append('stdout', this.streams.stdout.utf8.end());
    this.append('stderr', this.streams.stderr.utf8.end());
    this.ended = true;
    this.done.resolve([this.code, this.streams.stdout.text, this.streams.stderr.text]);
  }
}
