import { freshFrame } from './frame-runtime.mts';

// A desktop directory snapshot, with a mutable entry stamp to model name reuse.
export async function pathPicker(mode: 'direct' | 'gen', names: string[]) {
  const { Ed, L, EdHost } = freshFrame(mode), root = '/work', stamps = new Map<string, number>();
  const entries = new Set(names);
  EdHost.dirs = { cwd: root, home: '/home/test' };
  EdHost.files = { cwd: root, resolve: (p: string) => p, truename: (p: string) => p, label: (p: string) => p,
    stamp: (p: string) => String(stamps.get(p) ?? 0), tree: {
      entry: (p: string) => p === root ? { kind: 'dir', size: 0, mode: 0o755, mtime: 1 } :
        entries.has(p.slice(root.length + 1)) ? { kind: 'file', size: 3, mode: 0o644, mtime: stamps.get(p) ?? 0 } : null,
      names: () => names.slice(), list: () => ({ names: names.slice(), identity: 'fixture' }),
    } };
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  L.evalText(`(define path-result #f)
    (define-command (path-fixture-read)
      (set! path-result (guard (e (else (symbol->string (error-kind e)))) (read-file-name "Pick: "))))
    (set-command-cooperative! 'path-fixture-read)`);
  const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
  const ready = async () => {
    // Await source publication as well as dispatch; a render can itself request a page.
    Ed.miniCandidates();
    while (Ed.E.mini?.pending) { await Ed.E.mini.pending; Ed.miniCandidates(); }
  };
  return { Ed, L, stamps, key, ready, open: () => key('<cmd:path-fixture-read>') };
}
