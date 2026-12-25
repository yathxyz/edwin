/* Checked Git index edits. Scheme gets neither a path to write nor a patch to
   substitute. Both come from the private status rows under point at issue. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
class Pick { __print() { return '#<worktree-selection>'; } }
class Consent { __print() { return '#<worktree-consent>'; } }
interface Selection {
  pick: EdIndexPick; asked?: boolean; approval?: { receipt: Consent; patch: string };
  cancelled: boolean; dispatched?: boolean; stop?: () => void;
}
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
async function probe(repo: VcRepo, base: string) {
  allowed(); const dir = Ed.worktreeGitDir(repo), io = Ed.host.proc?.gitIndex;
  if (!io) return null;
  // An unverifiable index may still be displayed, never used to approve a write.
  try { return await io('revision', dir, base); } catch { return null; }
}
Ed.worktreeIndexFileRevision = repo => probe(repo, '');
Ed.worktreeIndexRevision = async (repo, observed) => {
  allowed(); const dir = Ed.worktreeGitDir(repo), before = observed ? observed.before : await Ed.worktreeIndexFileRevision(repo);
  if (!before) return null;
  let shared = observed?.path;
  if (shared === undefined) {
    const x = await Vc.run(repo, ['rev-parse', '--path-format=absolute', '--shared-index-path'], { timeout: 5000, maxBytes: 8192 });
    if (x.code !== 0 || x.error || x.timedOut || x.truncated || x.stdoutComplete === false) return null;
    shared = x.out.replace(/\n$/, '');
  }
  const base = shared.startsWith(dir + '/') ? shared.slice(dir.length + 1) : '';
  if (shared && (before === 'absent' || !/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base))) return null;
  // Bind Git's split-base name to these exact index bytes. Later compares can
  // hash the witnessed base directly, without rediscovering it with a child.
  const after = await probe(repo, base);
  return after && after.split('|', 1)[0] === before ? after : null;
};
Ed.worktreeIndexMatches = async (repo, expected) => {
  if (!expected) return false; // 'absent' is a receipt; null is not.
  return await probe(repo, expected.split('|')[1] ?? '') === expected;
};
Ed.issueWorktreeApply = pick => { const key = new Pick(); picks.set(key, { pick, cancelled: false }); return key; };
Ed.isWorktreeApplyTarget = v => { const s = v instanceof Pick && picks.get(v); return !!s && !s.cancelled; };
function cancel(s: Selection) {
  s.cancelled = true; s.stop?.(); return s.dispatched === true;
}
const PROOF_BYTES = 64 << 20;
function proofOutput(x: EdProcResult) {
  if (x.code !== 0 || x.signal || x.error || x.timedOut || x.truncated || x.stdoutComplete === false) return stale();
  return x.out;
}
const raw = (s: string) => encodeURIComponent(s).replace(/%([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const manifest = async (repo: VcRepo) => proofOutput(await Vc.run(repo, ['ls-files', '--stage', '-v', '-z', '--debug'],
  { timeout: 120000, maxBytes: PROOF_BYTES, rawStdout: true }));
type Entry = { mode: string; oid: string; flags: number };
// Paths are raw bytes, NUL-terminated (tabs/newlines are valid). Compare every
// unrelated entry, including stage, flags and cached stat; only the split-index
// in-memory "update in base" bit legitimately disappears on a full rewrite.
function* entries(list: string, selected: Map<string, Entry | null>) {
  const detail = /  ctime: \d+:\d+\n  mtime: \d+:\d+\n  dev: \d+\tino: \d+\n  uid: \d+\tgid: \d+\n  size: \d+\tflags: ([\da-f]+)\n/y;
  for (let at = 0; at < list.length;) {
    const tab = list.indexOf('\t', at), nul = list.indexOf('\0', at);
    if (tab < 0 || nul <= tab) return stale();
    detail.lastIndex = nul + 1;
    const m = detail.exec(list); if (!m) return stale();
    const path = list.slice(tab + 1, nul), flags = parseInt(m[1], 16) & ~0x08000000;
    if (selected.has(path)) {
      const e = /^[HhSs] ([0-7]{6}) ([\da-f]{40}(?:[\da-f]{24})?) 0$/.exec(list.slice(at, tab));
      if (!e || selected.get(path)) return stale();
      selected.set(path, { mode: e[1], oid: e[2], flags });
    } else yield list.slice(at, detail.lastIndex - m[1].length - 1) + flags;
    at = detail.lastIndex;
  }
}
// Each object is looked up by its full ID, never by a mutable :path or ref.
// Batch framing counts bytes; fail closed on missing objects, truncation,
// another type, or a size inconsistent with the bounded raw response.
function blobs(entries: (Entry | null)[], ids: string[], data: string) {
  const contents = new Map<string, string>(); let at = 0;
  for (const id of ids) {
    const nl = data.indexOf('\n', at);
    if (nl < 0 || nl - at > 96) return stale();
    const header = data.slice(at, nl).split(' ');
    if (header.length !== 3 || header[0] !== id || header[1] !== 'blob' || !/^\d+$/.test(header[2])) return stale();
    at = nl + 1; const end = at + Number(header[2]);
    if (end >= data.length || data[end] !== '\n') return stale();
    contents.set(id, data.slice(at, end)); at = end + 1;
  }
  if (at !== data.length) return stale();
  return entries.map(e => !e ? '' : e.mode === '160000' ? `Subproject commit ${e.oid}\n` : contents.get(e.oid)!);
}
async function compareManifests(patch: VcDiffFile, reverse: boolean, before: string, after: string, tick: () => Promise<void> | undefined) {
  const from = reverse ? patch.newPath : patch.oldPath, to = reverse ? patch.oldPath : patch.newPath;
  const paths = [from, to].filter((p): p is string => p !== null).map(raw);
  const old = new Map(paths.map(k => [k, null] as [string, Entry | null])), next = new Map(old);
  const a = entries(before, old), b = entries(after, next);
  for (;;) {
    const x = a.next(), y = b.next();
    if (x.value !== y.value || x.done !== y.done) return stale();
    if (x.done) break;
    const turn = tick(); if (turn) await turn;
  }
  const get = (m: typeof old, p: string | null) => p === null ? null : m.get(raw(p))!;
  const src = get(old, from), dst = get(next, to);
  if (!!src !== !!from || !!dst !== !!to || dst && dst.mode !== ((reverse ? patch.oldMode : patch.newMode) ?? src?.mode)) return stale();
  if (dst && dst.flags !== 0 && !(patch.status === 'copied' && reverse)) return stale();
  if (from !== to) {
    const copy = patch.status === 'copied';
    const retained = (a: Entry | null, b: Entry | null) => !!a && !!b && a.oid === b.oid && a.mode === b.mode && a.flags === b.flags;
    const priorTo = get(old, to);
    if (from && (copy && !reverse ? !retained(src, get(next, from)) : !!get(next, from)) ||
        to && (copy && reverse ? !retained(dst, priorTo) : priorTo && !(from === null && priorTo.flags & 0x20000000))) return stale();
  }
  return [src, dst];
}
// Do not accept the blob Git produced merely because Git succeeded. Compare
// prefix, changed span at its issued offset, and suffix to immutable blob data.
async function verifyCandidate(repo: VcRepo, patch: VcDiffFile, reverse: boolean, before: string, proof: string) {
  const maxBytes = PROOF_BYTES - before.length;
  if (maxBytes <= 0) return refuse('Git index proof exceeds the byte limit');
  let deadline = performance.now() + 4;
  const turn = async () => {
    const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 0); await promise;
    Vc.worktreeScopeOf?.(repo)?.check(); deadline = performance.now() + 4;
  };
  let pair!: (Entry | null)[], ids!: string[];
  const response = await Vc.runIndexProof(repo, proof, maxBytes, async manifest => {
    deadline = performance.now() + 4;
    pair = await compareManifests(patch, reverse, before, proofOutput(manifest), () => performance.now() >= deadline ? turn() : undefined);
    ids = [...new Set(pair.filter((e): e is Entry => !!e && e.mode !== '160000').map(e => e.oid))];
    return ids;
  });
  const [base, result] = blobs(pair, ids, response ? proofOutput(response) : '');
  const h = patch.hunks[0], count = reverse ? h.newLines : h.oldLines, start = reverse ? h.newStart : h.oldStart;
  let at = 0;
  for (let i = 0; i < start - (count ? 1 : 0); i++) {
    const nl = base.indexOf('\n', at); if (nl < 0) return stale(); at = nl + 1;
    if (!(i & 1023) && performance.now() >= deadline) await turn();
  }
  const left: string[] = [], right: string[] = [];
  for (let i = 0; i < h.lines.length; i++) {
    const line = h.lines[i], noLF = h.lines[i + 1]?.startsWith('\\');
    const bytes = raw(line.slice(1)) + (noLF ? '' : '\n');
    if (noLF) i++;
    if (line[0] !== '+') left.push(bytes);
    if (line[0] !== '-') right.push(bytes);
  }
  const removed = (reverse ? right : left).join(''), added = (reverse ? left : right).join('');
  if (!base.startsWith(removed, at) || result.length !== base.length - removed.length + added.length ||
      !result.startsWith(added, at) || result.slice(0, at) !== base.slice(0, at) ||
      result.slice(at + added.length) !== base.slice(at + removed.length)) return stale();
}
function atPoint(s: Selection) {
  const p = s.pick;
  if ((E.frame ?? E.implicit) !== p.frame || E.current !== p.origin || E.sel !== p.win) stale();
  current(s);
}
Ed.confirmWorktreeApply = async (value, operation) => {
  const s = selected(value), p = s.pick;
  atPoint(s);
  if (s.asked || operation !== L.intern(p.operation) || p.hunk === undefined) return refuse('Expected the issued hunk operation');
  s.asked = true;
  try {
    const body = p.file.hunks[p.hunk].lines;
    if (body.length > 8192) return refuse('Selected hunk exceeds the index edit limit');
    let units = 0;
    for (const line of body) if ((units += line.length + 1) > 1 << 20) return refuse('Selected hunk exceeds the index edit limit');
    const patch = p.patch();
    if (!patch) { Ed.message('No change selected'); return false; }
    if (patch.length > 1 << 20) return refuse('Selected patch exceeds the index edit limit');
    const check = () => atPoint(s);
    if (!p.pressed && !await Ed.yesOrNo(p.question, check, true)) { Ed.message('Git index left unchanged'); return false; }
    check();
    const receipt = new Consent();
    s.approval = { receipt, patch };
    return receipt;
  } finally { if (!s.approval) s.cancelled = true; }
};
Ed.applyWorktree = (value, operations, consent) => {
  allowed(); const s = selected(value), p = s.pick;
  atPoint(s);
  if (!Array.isArray(operations) || operations.length !== 1 || operations[0] !== L.intern(p.operation) || p.hunk === undefined)
    return refuse('Expected the issued hunk operation');
  if (!s.approval || consent !== s.approval.receipt) return refuse('Expected fresh consent for this exact worktree selection');
  const { patch } = s.approval;
  s.approval = undefined; // Consume before the first suspension, even on failure.
  return { result: runWorktreeApply(s, patch), cancel: () => cancel(s) };
};
async function runWorktreeApply(s: Selection, patch: string) {
  const p = s.pick;
  const io = Ed.host.proc?.gitIndex; if (!io) return refuse('This backend cannot compare and install the Git index');
  const dir = Ed.worktreeGitDir(p.repo); let candidate: string | null = null, checkTrust: (() => void) | undefined;
  const repo = Ed.forkWorktreeRepo(p.repo, close => { s.stop = close; });
  const interrupt = () => {
    if (p.frame.mini || p.frame.prompt !== null) return false; // a trust question owns its own quit
    cancel(s); return true;
  };
  const off = Ed.onForegroundQuit(interrupt, p.frame);
  let review = false;
  try {
    if (!p.frame.mini && p.frame.prompt === null && Ed.takeQueuedQuit(p.frame)) interrupt();
    current(s);
    const [delta, ...others] = VcDiff.parse(patch), paths = [p.file.oldPath, p.file.newPath].filter((n): n is string => n !== null);
    if (!delta || others.length || delta.hunks.length !== 1 || delta.notUtf8 || !paths.includes(p.path) ||
        [delta.oldPath, delta.newPath].some(n => n !== null && !paths.includes(n))) return stale();
    let before: string;
    const args = ['apply', '--cached', ...(p.operation === 'unstage' ? ['--reverse'] : []), '--whitespace=nowarn', '--no-ignore-whitespace'];
    const runApply = (prepare: NonNullable<VcRunOptions['checkedIndex']>['prepare']) =>
      Vc.run(repo, args, { timeout: 120000, maxBytes: 1 << 20, waitGroup: true, input: patch, checkedIndex: { dir, prepare } });
    const completed = (x: EdProcResult) => x.code === 0 && !x.signal && !x.error && !x.timedOut && !x.truncated && x.stdoutComplete !== false && x.groupComplete === true;
    const x = await runApply(async trust => {
      // Vc checked the effective repository and write trust. Compare every
      // byte under index.lock, not just the selected path.
      current(s); trust(); checkTrust = trust;
      const common = Vc.worktreeScopeOf?.(repo)?.commonDir;
      if (!common) return stale();
      const binding = Ed.worktreeWriteBinding(repo, dir, common);
      const { files, directories } = binding;
      try { candidate = await io('prepare', dir, p.revision, { root: repo.root, common, paths, files, directories }); }
      catch (e) { return refuse(`Cannot prepare Git index: ${Ed.errorText(e)}`); }
      if (!candidate) return stale();
      current(s); [before] = await Promise.all([manifest(repo), p.verify(repo)]); current(s); binding.check(); trust(); return candidate;
    });
    if (!completed(x))
      return refuse('Git could not prepare the selected change; the live index was not installed (see *vc-process*)');
    // No ambiguous failure here is reported as a rollback of Git's object writes.
    try {
      current(s); const staging = candidate!; candidate = null; // a failed seal also consumes the native transaction
      const proof = await io('seal', staging, '');
      candidate = staging;
      if (proof !== staging.slice(0, -'index'.length) + 'proof') return stale();
      await verifyCandidate(repo, delta, p.operation === 'unstage', before!, proof);
      before = '';
      // ls-files cannot attest opaque optional extensions (e.g. the cached
      // tree). Reproduce the issued edit with a fresh copy of the locked input
      // under the helper-free checked-apply policy. Native requires identical
      // bytes, not just another successful exit or matching display records.
      if (!completed(await runApply(async trust => { current(s); checkTrust!(); trust(); return staging; }))) return stale();
      current(s); await p.verify(repo); current(s); checkTrust!();
    }
    catch (e) { return refuse(`Git index not installed: ${Ed.errorText(e)} (Git may have prepared objects)`); }
    const installing = candidate!; candidate = null; // install consumes the private transaction, even on failure
    s.dispatched = true;
    let installed: string | null;
    try { installed = await io('install', installing, ''); }
    catch (e) { return refuse(`Git index installation not confirmed: ${Ed.errorText(e)}`); }
    await p.installed?.(installed);
    if (s.cancelled) Ed.message('Git index installation finished after the quit request');
    return true;
  } catch (e) {
    if (s.cancelled && !s.dispatched) L.signal('quit', 'Git index edit cancelled before installation');
    review = !s.dispatched;
    throw e;
  } finally {
    off(); s.stop?.(); s.stop = undefined; s.dispatched = false; s.cancelled = true;
    if (candidate) await io('abort', candidate, '');
    if (review) await p.review?.();
  }
}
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
        await p.verify(ctx.repo); if (!await Ed.worktreeIndexMatches(ctx.repo, p.revision)) stale();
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
