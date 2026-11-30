import type { UsageStorage } from '../../server/ai-model-accounting.mts';

export function standaloneUsageStorage(root: string, checkNamed: (file: string) => void): UsageStorage {
  const N = globalThis.__n as EdNatives & { decodeUtf8(bytes: Uint8Array): string | null };
  const { EdNativeHost: H, L: { S } } = globalThis;
  const file = H.join(root, 'usage.jsonl'), windows = N.windows();
  const refused = () => new S.SchemeError('user-error', 'Cannot access the local model usage ledger', []);
  function directory(path: string) {
    if (N.lstat(path)?.kind !== 'dir') throw refused();
    const real = H.truename(path);
    if (windows ? real.toLowerCase() !== path.toLowerCase() : real !== path) throw refused();
    const id = N.aiFileIdentity(path, true);
    if (id === null) throw refused();
    return id;
  }
  function createRoot() {
    if (!N.pathAbsent(root)) return;
    let parent = H.dirname(root);
    while (parent !== H.dirname(parent) && N.pathAbsent(parent)) parent = H.dirname(parent);
    directory(parent); // Do not create the state directory through a symlink.
    N.mkdirs(root, 0o700);
  }
  return {
    read() {
      try {
        if (N.pathAbsent(root)) return null;
        const id = directory(root);
        checkNamed(file);
        const bytes = N.readRegularFileBytes(file, Number.MAX_SAFE_INTEGER, true);
        if (directory(root) !== id) throw refused();
        if (bytes === null) return null;
        const text = N.decodeUtf8(bytes);
        if (text !== null) return text;
        // Bad UTF-8 in a partial row must not hide other complete rows.
        const lines: string[] = [];
        for (let first = 0; first < bytes.length;) {
          const end = bytes.indexOf(10, first);
          const line = N.decodeUtf8(bytes.subarray(first, end === -1 ? bytes.length : end));
          if (line !== null) lines.push(line);
          first = end === -1 ? bytes.length : end + 1;
        }
        return lines.join('\n');
      } catch { throw refused(); }
    },
    append(line) {
      createRoot();
      directory(root);
      checkNamed(file);
      N.appendFile(file, line, true);
    },
  };
}
