/* Checked Git index edits. Scheme gets neither a path to write nor a patch to
   substitute. Both come from the private status rows under point at issue. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
class Pick { __print() { return '#<worktree-selection>'; } }
interface Selection { pick: EdIndexPick; started: boolean; cancelled: boolean; dispatched?: boolean; stop?: () => void }
const picks = new WeakMap<Pick, Selection>();
const refuse = (s: string): never => L.signal('user-error', s);
const stale = () => refuse('Git status changed or could not be verified; nothing was written. Review the refreshed status and try again');
function allowed() { const why = Ed.proc.refusal(); if (why) L.signal('process-error', why); }
function selected(value: SchemeValue) {
  const s = value instanceof Pick && picks.get(value);
  return s && !s.cancelled ? s : refuse('Invalid or expired worktree selection');
}
function current(s: Selection) {
  allowed(); const p = s.pick;
  if (s.cancelled || p.frame !== E.implicit && !Ed.frameLive(p.frame) || p.frame.sel !== p.win || p.win.buffer !== p.origin || !E.buffers.includes(p.origin)) stale();
  Ed.withCommandFrame(p.frame, p.check);
  Ed.worktreeGitDir(p.repo); // validate the held repository, not a fresh pathname lookup
}
Ed.worktreeIndexRevision = async repo => {
  allowed(); const dir = Ed.worktreeGitDir(repo), io = Ed.host.proc?.gitIndex;
  if (!io) return null;
  // The split index references a separate shared base. Git supplies its name;
  // the native worker hashes that immutable base too, both now and under lock.
  const x = await Vc.run(repo, ['rev-parse', '--path-format=absolute', '--shared-index-path'], { timeout: 5000, maxBytes: 8192 });
  if (x.code !== 0 || x.error || x.timedOut || x.truncated || x.stdoutComplete === false) return null;
  const shared = x.out.replace(/\n$/, '');
  const base = shared.startsWith(dir + '/') ? shared.slice(dir.length + 1) : '';
  if (shared && !/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) return null;
  // Refusing a special/oversize index must not prevent a read-only status.
  try { return await io('revision', dir, base); } catch { return null; }
};
Ed.issueWorktreeApply = pick => { const key = new Pick(); picks.set(key, { pick, started: false, cancelled: false }); return key; };
Ed.isWorktreeApplyTarget = v => { const s = v instanceof Pick && picks.get(v); return !!s && !s.cancelled; };
Ed.cancelWorktreeApply = key => {
  const s = key instanceof Pick && picks.get(key); if (!s) return false;
  s.cancelled = true; s.stop?.(); return s.dispatched === true;
};
Ed.applyWorktree = async (value, operations, consent) => {
  allowed(); const s = selected(value), p = s.pick;
  if (s.started || (E.frame ?? E.implicit) !== p.frame || E.current !== p.origin || E.sel !== p.win) return stale();
  if (!Array.isArray(operations) || operations.length !== 1 || operations[0] !== L.intern(p.operation) || consent !== true || p.hunk === undefined)
    return refuse('Expected the issued hunk operation and affirmative consent');
  s.started = true;
  const io = Ed.host.proc?.gitIndex; if (!io) return refuse('This backend cannot compare and install the Git index');
  const dir = Ed.worktreeGitDir(p.repo); let candidate: string | null = null, checkTrust: (() => void) | undefined;
  const repo = Ed.forkWorktreeRepo(p.repo, close => { s.stop = close; });
  const interrupt = () => {
    if (p.frame.mini || p.frame.prompt !== null) return false; // a trust question owns its own quit
    Ed.cancelWorktreeApply(value); return true;
  };
  const off = Ed.onForegroundQuit(interrupt, p.frame);
  try {
    if (!p.frame.mini && p.frame.prompt === null && Ed.takeQueuedQuit(p.frame)) interrupt();
    current(s);
    const body = p.file.hunks[p.hunk].lines;
    if (body.length > 8192) return refuse('Selected hunk exceeds the index edit limit');
    let units = 0;
    for (const line of body) if ((units += line.length + 1) > 1 << 20) return refuse('Selected hunk exceeds the index edit limit');
    const patch = p.patch(); if (!patch) { Ed.message('No change selected'); return false; }
    if (patch.length > 1 << 20) return refuse('Selected patch exceeds the index edit limit');
    const args = ['apply', '--cached', ...(p.operation === 'unstage' ? ['--reverse'] : []), '--whitespace=nowarn', '--no-ignore-whitespace'];
    const x = await Vc.run(repo, args, { timeout: 120000, maxBytes: 1 << 20, input: patch,
      checkedIndex: { dir, async prepare(trust) {
        // Vc has already performed its effective repository and write-trust checks.
        // The helper now takes index.lock and compares every byte, not only this path.
        current(s); trust(); checkTrust = trust;
        try { candidate = await io('prepare', dir, p.revision); }
        catch (e) { return refuse(`Cannot prepare Git index: ${Ed.errorText(e)}`); }
        if (!candidate) return stale();
        current(s); await p.verify(repo); current(s); trust(); return candidate;
      } },
    });
    if (x.code !== 0 || x.error || x.timedOut || x.truncated || x.stdoutComplete === false)
      return refuse('Git could not prepare the selected change; the live index was not installed (see *vc-process*)');
    // No ambiguous failure here is reported as a rollback of Git's object writes.
    try { current(s); await p.verify(repo); current(s); checkTrust!(); }
    catch (e) { return refuse(`Git index not installed: ${Ed.errorText(e)} (Git may have prepared objects)`); }
    const installing = candidate!; candidate = null; // install consumes the private transaction, even on failure
    s.dispatched = true;
    try { await io('install', installing, ''); }
    catch (e) { return refuse(`Git index installation not confirmed: ${Ed.errorText(e)}`); }
    if (s.cancelled) Ed.message('Git index installation finished after the quit request');
    return true;
  } catch (e) {
    if (s.cancelled && !s.dispatched) L.signal('quit', 'Git index edit cancelled before installation');
    throw e;
  } finally {
    off(); s.stop?.(); s.stop = undefined; s.dispatched = false; s.cancelled = true;
    if (candidate) await io('abort', candidate, '');
  }
};
// Page the selected file/hunk already captured by status. Scalar row payloads
// are copies of display data, never authority to stage or unstage those lines.
(Ed.worktreeProviders ??= {})['git:diff'] = (ctx, filter) => {
  if (!Array.isArray(filter) || filter.length !== 1) return refuse('Expected one issued status selection for a diff');
  const s = selected(filter[0]), p = s.pick;
  if (ctx.origin !== p.origin || ctx.frame !== p.frame || ctx.win !== p.win || ctx.repo.root !== p.repo.root || Ed.worktreeGitDir(ctx.repo) !== Ed.worktreeGitDir(p.repo)) return stale();
  current(s);
  let first = true, closed = false, h = p.hunk ?? 0, line = -1; const end = p.hunk === undefined ? p.file.hunks.length : h + 1;
  let header = p.hunk === undefined ? 0 : p.file.header.length;
  return {
    async read(limit, ms) {
      ctx.check(); current(s);
      if (first) {
        await p.verify(ctx.repo); if (await Ed.worktreeIndexRevision(ctx.repo) !== p.revision) stale();
        ctx.check(); current(s); first = false;
      }
      if (closed) return { rows: [], done: true };
      const rows: EdViewRow[] = [], start = performance.now();
      while ((header < p.file.header.length || h < end) && rows.length < limit && (!rows.length || performance.now() - start < ms)) {
        if (header < p.file.header.length) {
          rows.push([[p.path, -1, header], p.diffRevision, [L.intern('header'), p.file.header[header++]]]);
          continue;
        }
        const chunk = p.file.hunks[h], text = line < 0 ? chunk.header : chunk.lines[line];
        rows.push([[p.path, h, line], p.diffRevision, [L.intern(line < 0 ? 'hunk' : 'line'), text]]);
        if (++line === chunk.lines.length) { h++; line = -1; }
      }
      return { rows, done: header === p.file.header.length && h === end };
    }, close() { closed = true; },
  };
};
})();
