// Standalone reviewed ACP/program traffic goes straight to the native child.
import type { ExternalTransport, Pipe, PipeExit } from '../../server/ai-external.mts';
import type { AiFrame } from '../../server/ai-owner.mts';
import { byteLength } from '../../server/ai-owner.mts';

const MAX_PIPES = 8, OUTPUT_MAX = 1 << 20, INPUT_MAX = 8 << 20;
const refusal = 'External AI requires a live native editor frame with local process support.';

export function standaloneExternal(): ExternalTransport & {
  review(launch: Pipe['review'], preview: string, cancel: EdPromptCancel): Promise<unknown>;
} {
  const { Ed, __n: N } = globalThis;
  const prepared = new Map<Pipe['review'], { pin: EdReviewedAiLaunch; stdin: string | undefined; cancel?: EdPromptCancel }>();
  const available = (frame: AiFrame) => !frame.closed && !frame.client.closed && Ed.proc.reviewedAiLaunchAvailable();
  return {
    available, unavailable: refusal,
    recipient(input) {
      if (/[?#]/.test(input)) return null;
      const parsed = (N as EdNatives & { aiHttpUrl(s: string): { protocol: string; url: string } | null }).aiHttpUrl(input);
      return parsed?.protocol === 'https:' ? parsed.url : null;
    },
    async review(launch, preview, cancel) {
      const pending = prepared.get(launch);
      if (!pending || pending.cancel || preview !== (pending.stdin === undefined ? '' : `Stdin (literal): ${JSON.stringify(pending.stdin)}`)) return false;
      pending.cancel = cancel;
      try { return { review: true, approved: await pending.pin.approve(cancel), id: launch.id }; }
      finally { pending.cancel = undefined; }
    },
    prepare(frame, launch, stdin) {
      if (!available(frame)) throw new Error(refusal);
      if (prepared.size >= MAX_PIPES) throw new Error('Too many local AI processes');
      if ((launch.mode === 'program') !== (stdin !== undefined) || byteLength(launch.recipient) > 512)
        throw new Error('Invalid local AI launch');
      const review = Object.freeze({ ...launch, argv: Object.freeze([...launch.argv]), id: crypto.randomUUID().replace(/-/g, '') });
      const alive = () => prepared.has(review) && available(frame);
      const pending: NonNullable<ReturnType<typeof prepared.get>> = { pin: Ed.proc.reviewedAiLaunch(review, stdin ?? null, alive, false), stdin };
      prepared.set(review, pending);
      const ended = Promise.withResolvers<PipeExit>();
      const queue: string[] = [];
      let proc: EdProc | null = null, reader: ((text: string | null) => void) | undefined, unwatch: (() => void) | undefined;
      let done = false, started = false, eof = false, inputBytes = 0, outputBytes = 0, inputAt = 0;
      function finish(status: PipeExit) {
        if (done) return;
        done = true;
        prepared.delete(review);
        unwatch?.();
        if (pending.cancel) {
          pending.cancel.cancelled = true;
          pending.cancel.onCancel?.();
        }
        reader?.(null); reader = undefined;
        ended.resolve(status);
      }
      function abort(reason: string) {
        queue.length = 0;
        if (done) return;
        try { proc?.kill('KILL'); } catch { /* the child may already have exited */ }
        finish({ code: null, signal: null, reason });
      }
      function output(text: string, stderr: boolean) {
        if (done) return;
        if ((outputBytes += byteLength(text)) > OUTPUT_MAX) return abort('output-limit');
        if (stderr || !text) return;
        if (reader) { reader(text); reader = undefined; }
        else queue.push(text);
      }
      unwatch = frame.onClose(() => abort('frame-closed'));
      return {
        review, exit: ended.promise,
        async start() {
          if (done || started) throw new Error('Local AI launch is no longer available');
          started = true;
          const child = pending.pin.start({ onOut: text => output(text, false), onErr: text => output(text, true) });
          if (typeof child === 'string') { abort(child); throw new Error(`Local AI process unavailable (${child})`); }
          if (done) { child.kill('KILL'); throw new Error('Local AI launch was closed'); }
          proc = child;
          void child.exit.then(e => finish({ code: e.code ?? null, signal: e.signal ?? null,
            reason: e.timedOut ? 'timeout' : e.truncated ? 'output-limit' : e.error || e.stdoutComplete === false ? 'output-invalid' : null }),
          () => abort('launch-failed'));
        },
        write(text) {
          let reason: string | undefined;
          if (done || !proc || eof || /\p{Cs}/u.test(text)) reason = 'input-closed';
          else if ((inputBytes += byteLength(text)) > INPUT_MAX) reason = 'input-limit';
          else if (stdin !== undefined && !stdin.startsWith(text, inputAt)) reason = 'input-changed';
          else if (text) {
            try { if (!proc.write(text)) reason = 'input-closed'; }
            catch { reason = 'input-closed'; }
          }
          if (reason) { abort(reason); throw new Error(`Local AI process refused input (${reason})`); }
          inputAt += text.length;
        },
        closeStdin() {
          if (done || !proc || eof) return;
          if (stdin !== undefined && inputAt !== stdin.length) { abort('input-changed'); return; }
          eof = true;
          try { proc.closeStdin(); } catch { abort('input-closed'); }
        },
        close() { abort('closed'); },
        next() {
          const text = queue.shift();
          if (text !== undefined || done) return Promise.resolve(text ?? null);
          if (reader) return Promise.reject(new Error('Local AI stdout already has a reader'));
          return new Promise(resolve => { reader = resolve; });
        },
      };
    },
  };
}
