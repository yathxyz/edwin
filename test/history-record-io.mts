import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Standalone history's native boundary over real files, including its lease and moved prefix.
export function historyRecordIO(root: string, published?: (file: string) => void) {
  const lock = path.join(root, 'file-history', 'write.lock');
  return {
    aiSha256: (s: string) => createHash('sha256').update(s).digest('hex'),
    fileStamp: (p: string) => {
      const st = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeNs}` : null;
    },
    pathAbsent: (p: string) => !fs.existsSync(p),
    lstat: (p: string) => {
      const st = fs.lstatSync(p, { throwIfNoEntry: false }); if (!st) return null;
      return { kind: st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other', size: st.size, mtime: st.mtimeMs };
    },
    readRegularFileBytes: (p: string, limit: number) => {
      const st = fs.lstatSync(p); return st.isFile() && st.size <= limit ? fs.readFileSync(p) : null;
    },
    decodeUtf8: (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    encodeUtf8: (text: string) => new TextEncoder().encode(text),
    mkdirs: (p: string, mode: number) => fs.mkdirSync(p, { recursive: true, mode }),
    readDir: (p: string) => fs.readdirSync(p, { withFileTypes: true }).map(e => [e.name, e.isDirectory()]),
    tryStateLock: (p: string) => { assert.equal(p, lock); return fs.openSync(p, 'wx', 0o600); },
    releaseStateLock: (fd: number) => { fs.closeSync(fd); fs.unlinkSync(lock); },
    writeHistoryRecord: (p: string, prefix: Uint8Array<ArrayBuffer>, tail: string) => {
      const bytes = structuredClone(prefix, { transfer: [prefix.buffer] });
      const temp = p + '.tmp', fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, bytes); fs.writeFileSync(fd, tail); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, p);
      const parent = fs.openSync(path.dirname(p), 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      published?.(p);
      return bytes;
    },
  };
}
