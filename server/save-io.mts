// The checked writer is one transaction. Drive its bulk descriptor operations either
// asynchronously (daemon) or inline (synchronous filesystem callers). Deliver I/O
// errors back inside the transaction so its finally blocks retain ownership of fds.
import fs from 'node:fs';

type IO = { op: 'sync'; fd: number } | { op: 'read' | 'write'; fd: number; buf: Uint8Array; off: number; len: number; pos: number };
export type SaveSteps<T> = Generator<IO, T, number>;

export function runSaveSync<T>(steps: SaveSteps<T>): T {
  let step = steps.next();
  while (!step.done) {
    const io = step.value;
    let n: number;
    try {
      if (io.op === 'sync') { fs.fsyncSync(io.fd); n = 0; }
      else n = io.op === 'read' ? fs.readSync(io.fd, io.buf, io.off, io.len, io.pos) : fs.writeSync(io.fd, io.buf, io.off, io.len, io.pos);
    } catch (e) { step = steps.throw(e); continue; }
    step = steps.next(n);
  }
  return step.value;
}

export async function runSaveAsync<T>(steps: SaveSteps<T>): Promise<T> {
  let step = steps.next();
  while (!step.done) {
    const io = step.value;
    let n: number;
    try {
      n = await new Promise<number>((resolve, reject) => {
        const done = (e: NodeJS.ErrnoException | null, count = 0) => e ? reject(e) : resolve(count);
        if (io.op === 'sync') fs.fsync(io.fd, done);
        else if (io.op === 'read') fs.read(io.fd, io.buf, io.off, io.len, io.pos, done);
        else fs.write(io.fd, io.buf, io.off, io.len, io.pos, done);
      });
    } catch (e) { step = steps.throw(e); continue; }
    step = steps.next(n);
  }
  return step.value;
}
