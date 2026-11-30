// Standalone review logs are ordinary local files under the canonical notes directory.
import type { ReviewStorage } from '../../src/board-reviews.mts';

export const STANDALONE_REVIEW_HOST = 'standalone';
const MAX_LOG_BYTES = 16 * 1024 * 1024;
type AppendTarget = { path: string; dirId: string };
const refused = (message: string) => Object.assign(new Error(message), { code: 'refused_path' });

export function standaloneReviewStorage(root: string): ReviewStorage<AppendTarget> {
  const { __n: N, EdNativeHost: H } = globalThis, windows = N.windows();
  const dir = root && H.join(root, '.reviews');
  function canonical(path: string) {
    const real = N.realpath(path);
    if (real === null) return false;
    if (!windows) return real === path;
    const normalized = H.resolve(real.replace(/\\/g, '/').replace(/^\/\/\?\/UNC\//i, '//').replace(/^\/\/\?\/(?=[a-z]:\/)/i, ''));
    return normalized.toLowerCase() === path.toLowerCase();
  }
  function directory(path: string) {
    return N.lstat(path)?.kind === 'dir' && canonical(path) ? N.aiFileIdentity(path, true) : null;
  }
  const rootId = root ? directory(root) : null;
  const directoryId = () => rootId && directory(root) === rootId ? directory(dir) : null;
  const safeName = (name: string) => name.endsWith('.jsonl') && !/[\0/]/.test(name) && !(windows && /[\\:]/.test(name));
  function logEntry(path: string) {
    const entry = N.lstat(path);
    if (!entry && N.pathAbsent(path)) return null;
    if (entry?.kind !== 'file' || !canonical(path)) throw refused('Review log must be a regular file, not a link');
    if (entry.size > MAX_LOG_BYTES) throw refused('Review log exceeds its size limit');
    return entry;
  }
  function readText(bytes: Uint8Array) {
    const text = N.decodeUtf8(bytes);
    if (text !== null) return text;
    // A torn multibyte write must not hide the rest of the log. Leave JSON parsing to the shared reader.
    const lines: string[] = [];
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start), end = newline < 0 ? bytes.length : newline;
      const line = N.decodeUtf8(bytes.subarray(start, end));
      if (line !== null) lines.push(line);
      start = end + 1;
    }
    return lines.join('\n');
  }
  return {
    dir,
    list() {
      const id = directoryId();
      if (!id) return [];
      const names = N.readDir(dir).map(([name]) => name);
      return directoryId() === id ? names : [];
    },
    read(name) {
      const id = directoryId();
      if (!id || !safeName(name)) return null;
      const path = H.join(dir, name);
      if (!logEntry(path)) return null;
      // The bounded native reader also refuses a final symlink or nonregular file swapped in since lstat.
      const bytes = N.readRegularFileBytes(path, MAX_LOG_BYTES);
      return bytes !== null && directoryId() === id ? readText(bytes) : null;
    },
    prepareAppend(name) {
      if (!safeName(name)) throw refused('Invalid review log name');
      if (!rootId || directory(root) !== rootId) throw refused('Notes root is not a canonical local directory');
      if (N.pathAbsent(dir)) N.mkdirs(dir, 0o700);
      const dirId = directoryId();
      if (!dirId) throw refused('Review directory must be under the notes root and not a link');
      const path = H.join(dir, name);
      logEntry(path);
      return { path, dirId };
    },
    append({ path, dirId }, text) {
      const checkDir = () => {
        if (directoryId() !== dirId) throw refused('Review directory changed before append');
      };
      checkDir();
      if (text.length > MAX_LOG_BYTES) throw refused('Review log exceeds its size limit');
      const more = N.encodeUtf8(text), remaining = MAX_LOG_BYTES - more.length;
      if (remaining < 0) throw refused('Review log exceeds its size limit');
      const lock = N.tryStateLock(`${path}.lock`, true);
      if (lock === null) throw new Error('Another editor is appending reviews');
      let staged: string | null = null;
      try {
        checkDir();
        const entry = logEntry(path), stamp = entry ? N.fileStamp(path) : null;
        let next = more;
        if (entry) {
          if (entry.size > remaining) throw refused('Review log exceeds its size limit');
          const bytes = N.readRegularFileBytes(path, remaining);
          if (stamp === null || bytes === null) throw refused('Cannot read the existing review log');
          next = new Uint8Array(bytes.length + more.length);
          next.set(bytes);
          next.set(more, bytes.length);
        }
        // Unlike the ordinary editor write, publishing by rename never updates a symlink or a hard link in place.
        checkDir();
        const temp = H.join(dir, `.append-${crypto.randomUUID()}.tmp`);
        N.writeFile(temp, next, true);
        staged = temp;
        checkDir();
        const current = logEntry(path);
        if (current ? stamp === null || N.fileStamp(path) !== stamp : stamp !== null) throw refused('Review log changed before append');
        N.rename(temp, path);
        staged = null;
      } finally {
        try { if (staged !== null && directoryId() === dirId) N.remove(staged); }
        finally { N.releaseStateLock(lock); }
      }
    },
  };
}
