/* Git history's bounded read adapter. A chunk of Git records is private; its
   separately encoded Scheme rows cannot replace the records behind a display. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const refuse = (why: string): never => L.signal('user-error', why);
function displayLayout(): EdHistoryLayout {
  const style = L.call('worktree--history-layout', []);
  if (!Array.isArray(style)) return refuse('Invalid Git history layout');
  const [hash, ref, dim, gap, tail, open, close, width] = style;
  const face = (n: SchemeValue): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 8;
  const separator = (s: SchemeValue): s is string => typeof s === 'string' && s.length <= 8 && !/[^ ()]/.test(s);
  if (style.length !== 8 || !face(hash) || !face(ref) || !face(dim) || !separator(gap) || !separator(tail) ||
      !separator(open) || !separator(close) || typeof width !== 'number' || !Number.isInteger(width) || width < 0 || width > 64)
    return refuse('Invalid Git history layout');
  return { hash, ref, dim, gap, tail, open, close, width };
}
Ed.gitHistoryPage = <T>(ctx: EdWorktreeContext, listing: EdHistoryListing<T>): EdWorktreeSource => {
  let at = 0, offset = 0, chunk: T[] = [], more = true, done = false, closed = false, published = false;
  const style = listing.install && displayLayout();
  let kept: T[] | undefined;
  const take = (limit: number) => {
    const n = Math.min(chunk.length - offset, limit), rows = new Array<EdViewRow>(n);
    for (let i = 0; i < n; i++) rows[i] = listing.row(chunk[offset++], at++);
    done = offset === chunk.length && (!more || at === listing.count);
    return { rows, done };
  };
  return {
    requireExhausted: true,
    // No I/O, yield or preparation inside an already fetched Git page. The worktree
    // wrapper still checks the live pin before returning these separately encoded rows.
    readBuffered(limit) { return !closed && offset + limit < chunk.length ? take(limit) : undefined; },
    async read(limit) {
      if (closed || done) return { rows: [], done: true };
      if (offset === chunk.length) {
        const n = Math.min(listing.batch || limit, listing.count - at);
        const page = await listing.fetch(at, n);
        if (closed || page.items.length > n || page.more && !page.items.length) refuse('Invalid Git history page');
        chunk = page.items; offset = 0; more = page.more;
        if (style) {
          if (!kept) kept = chunk;
          else for (const item of chunk) kept.push(item);
        }
      }
      const page = take(limit);
      if (done && listing.prepare && kept && style) await listing.prepare(kept, more, style);
      return page;
    },
    publish(...args) {
      ctx.check();
      if (!listing.install || !kept || !style || closed || published || !done || args.length !== 1 || args[0] !== at)
        return refuse('Not the completed history request for this display');
      published = true;
      return listing.install(kept, more, style);
    },
    close() { closed = true; chunk = []; kept = undefined; },
  };
};
// A refresh can use the disk after the source buffer is killed, but never a
// different editor buffer found by name. A changed canonical path or revision
// invalidates the input, including a not-yet-committed line's visit target.
Ed.gitBlameInput = (repo, file, src) => {
  const host = Ed.host.files;
  if (!host || !host.tree) return refuse('Git blame needs local files');
  const prefix = repo.root.replace(/\/$/, '') + '/', path = file.slice(prefix.length);
  if (!file.startsWith(prefix) || path.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git') || path.includes('\0'))
    return refuse('Blamed file is not in the work tree');
  const tree = host.tree, entry = tree.entry(file), version = src ? src.ver : false, modified = !!src?.modified;
  if (entry?.kind !== 'file' || host.truename(file) !== file) return refuse('Blame needs a regular file in the work tree');
  const stamp = entry.revision;
  if (!stamp || !tree.probe || !tree.readListed) return refuse('Cannot pin the blamed file revision');
  const cap = 16 * 1024 * 1024;
  if (entry.size > cap || modified && src!.rope.length > (cap - 3) / 3) return refuse('Blamed file exceeds the byte limit');
  const check = () => {
    const current = Ed.host.files === host && host.tree === tree && host.truename(file) === file ? tree.entry(file) : null;
    if (current?.kind !== 'file' || current.revision !== stamp ||
        src && (!E.buffers.includes(src) || src.ver !== version || src.modified !== modified || !src.file || host.truename(src.file) !== file))
      refuse('Stale blamed file; refresh its blame');
  };
  return { path, src, stamp, version, check, async read(onClose) {
    check();
    const split = path.lastIndexOf('/'), parent = split < 0 ? repo.root : prefix + path.slice(0, split);
    const probe = await tree.probe!(parent, path.slice(split + 1), onClose);
    if (probe.dir !== parent || !probe.identity || probe.entry?.kind !== 'file' || probe.entry.revision !== stamp)
      return refuse('Stale blamed file; refresh its blame');
    // A native regular entry has no link referent: its own revision identifies the opened file.
    const snapshot = await tree.readListed!(file, { parentIdentity: probe.identity, entryRevision: stamp, referent: stamp }, onClose);
    check();
    if (!snapshot || !('rope' in snapshot) || snapshot.revision !== stamp)
      return refuse('Stale blamed file; refresh its blame');
    const visited = src?.disk?.revision, opened = snapshot.diskRevision;
    if (visited && (visited.kind !== 'file' || visited.identity !== opened?.identity || !modified && visited.content !== opened.content))
      return refuse('The visited file changed on disk; review it before blaming');
    const format = (modified && src!.fileFormat) || snapshot.format;
    if (format.binary || format.encoding !== 'utf-8' && format.encoding !== 'latin-1')
      return refuse('Cannot blame this file losslessly through UTF-8 process input');
    let text = (modified ? src!.rope : snapshot.rope).toString();
    if (text.includes('\0') || !text.isWellFormed() || format.encoding === 'latin-1' && /[^\x00-\x7f]/.test(text))
      return refuse('Cannot blame this file losslessly through UTF-8 process input');
    if (format.eol === 'crlf') text = text.replace(/\n/g, '\r\n');
    return format.bom ? '\ufeff' + text : text;
  } };
};
})();
