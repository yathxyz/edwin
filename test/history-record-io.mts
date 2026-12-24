import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Standalone history's native boundary over real files, including its lease and moved prefix.
export function historyRecordIO(root: string, published?: (file: string) => void) {
  const dir = path.join(root, 'file-history'), writes = new Map<number, () => void>();
  let seq = 0;
  const io = {
    aiSha256: (s: string) => createHash('sha256').update(s).digest('hex'),
    fileStamp: (p: string) => {
      const st = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeNs}` : null;
    },
    pathAbsent: (p: string) => !fs.existsSync(p),
    readRegularFileBytes: (p: string, limit: number) => {
      const st = fs.lstatSync(p); return st.isFile() && st.size <= limit ? fs.readFileSync(p) : null;
    },
    decodeUtf8: (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    encodeUtf8: (text: string) => new TextEncoder().encode(text),
    /* The file changes when the reply comes, not before, so a caller that forgets to wait is caught. */
    writeHistoryRecord: (at: string, p: string, stamp: string | null, prefix: Uint8Array<ArrayBuffer>, tail: string,
      reply: (error: string | null, stamp: string | null, prefix: Uint8Array) => void) => {
      assert.equal(at, dir); assert.equal(writes.size, 0, 'two history writes at once');
      const bytes = structuredClone(prefix, { transfer: [prefix.buffer] }), id = ++seq;
      writes.set(id, () => {
        writes.delete(id);
        const now = io.fileStamp(p);
        if (now !== stamp && now !== null) return reply('local history was advanced by another editor', null, bytes);
        const temp = p + '.tmp', fd = fs.openSync(temp, 'wx', 0o600);
        try { fs.writeFileSync(fd, bytes); fs.writeFileSync(fd, tail); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(temp, p);
        const parent = fs.openSync(dir, 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
        published?.(p);
        reply(null, io.fileStamp(p), bytes);
      });
      setImmediate(() => writes.get(id)?.());
      return id;
    },
    waitStateWrite: (id: number) => writes.get(id)?.(),
  };
  return io;
}
