/* Repository handles are receipts, not path or process capabilities. The only
   non-presentation values crossing Scheme are issued by this image. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const D = L.D<SchemeProcedure>, frame = () => E.frame ?? E.implicit;
const fail = (why: string): never => L.signal('user-error', why);
const stale = (): never => L.signal('stale-view-stream', 'Worktree request or its origin changed');
const kinds = ['status', 'blame', 'log', 'diff'] as const;
function choice<T extends string>(v: SchemeValue, allowed: readonly T[]): T {
  return v instanceof L.Sym && allowed.includes(v.name as T) ? v.name as T : fail('Unknown worktree request kind or backend');
}
function arity(name: string, a: SchemeValue[], n: number) {
  if (a.length !== n) L.signal('wrong-number-of-arguments', name, a.length);
}
function permitted() { const why = Ed.proc.refusal(); if (why) L.signal('process-error', why); }
function filterOf(kind: EdWorktreeKind, v: SchemeValue) {
  if (v === false) return v;
  if (!Array.isArray(v) || v.length > 8 || v.some(x => !(typeof x === 'string' && x.length <= 4096 || x instanceof L.Sym ||
    typeof x === 'number' && Number.isSafeInteger(x) || typeof x === 'boolean' || kind === 'diff' && Ed.isWorktreeApplyTarget(x))))
    return fail('Invalid worktree filter');
  return v.slice(); // Never keep a mutable Scheme vector as the request.
}
function sameFilter(a: SchemeValue, b: SchemeValue) {
  return a === b || Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
}
let epoch = 0;
class Origin {
  readonly frame = frame();
  readonly tab = this.frame.tab;
  readonly win = this.frame.sel!;
  readonly binding = this.win.displayBinding;
  readonly b = E.current;
  readonly file = this.b.file;
  readonly id = this.b.id;
  readonly shared = this.b.shared;
  readonly sync = this.b.sync;
  readonly fileId = this.b.meta?.fileIdentity;
  readonly generation = this.sync?.incarnation;
  readonly directory = this.b.directory;
  readonly listed = this.directory?.dir;
  readonly compile = this.b.compile;
  readonly cwd = Ed.host.files?.cwd;
  readonly files = Ed.host.files;
  readonly proc = Ed.host.proc;
  readonly epoch = epoch;
  readonly from = displays.get(this.b);
  readonly vcs = Ed.vcViewRepo?.(this.b);
  readonly backend: EdWorktreeBackend;
  readonly kind?: EdWorktreeKind;
  readonly filter: SchemeValue;
  readonly path?: string;
  admitted?: Repo;
  spent = false;
  constructor(backend: EdWorktreeBackend, filter: SchemeValue, kind?: EdWorktreeKind, path?: string) {
    this.backend = backend; this.kind = kind; this.filter = filter; this.path = path;
  }
  __print() { return '#<worktree-origin>'; }
}
function atOrigin(o: Origin) {
  return o.frame.sel === o.win && o.frame.tab === o.tab && o.win.buffer === o.b && o.win.displayBinding === o.binding &&
    Ed.bufferLive(o.b) && o.b.file === o.file && o.b.id === o.id && o.b.shared === o.shared && o.b.sync === o.sync &&
    o.sync?.incarnation === o.generation && o.b.meta?.fileIdentity === o.fileId && o.b.directory === o.directory &&
    o.b.directory?.dir === o.listed && o.b.compile === o.compile && o.from === displays.get(o.b);
}
function scope(o: Origin) {
  return o.epoch === epoch && (o.frame === E.implicit || Ed.frameLive(o.frame)) && o.frame.tabs.includes(o.tab) &&
    Ed.host.proc === o.proc && Ed.host.files === o.files && o.files?.cwd === o.cwd;
}
function capture(backend: EdWorktreeBackend, filter: SchemeValue, kind?: EdWorktreeKind, path?: string, localOnly = false) {
  if (!localOnly) permitted();
  if (!E.sel || E.mini || E.current !== E.sel.buffer || !Ed.bufferLive(E.current)) return stale();
  return new Origin(backend, filter, kind, path);
}
// Close real backend handles deterministically. A view of a commit may outlive
// the status which opened it; both hold a reference to the *same* identity pin.
class Pins {
  n = 1;
  readonly stops = new Set<() => void>();
  add = (fn: () => void) => { if (!this.n) fn(); else this.stops.add(fn); };
  drop() { if (this.n && !--this.n) { for (const f of this.stops) f(); this.stops.clear(); } }
}
const pinned = new WeakMap<VcRepo, Pins>();
const displays = new Map<EdBuffer, VcRepo>();
function forget(b: EdBuffer) { const r = displays.get(b); if (r) { displays.delete(b); pinned.get(r)!.drop(); } }
// A native command may still be asking questions when its issuing buffer
// publishes a newer snapshot. Keep its original repository, never the new one.
Ed.holdWorktreeRepo = r => {
  const p = pinned.get(r);
  if (!p) return undefined; // A legacy command issued outside a worktree display.
  if (!p.n) return stale();
  ++p.n;
  return () => p.drop();
};
Ed.retainWorktreeRepo = (b, r) => {
  const p = pinned.get(r), was = displays.get(b);
  if (was === r) return;
  if (p && !p.n) stale();
  if (was) forget(b);
  if (p) { ++p.n; displays.set(b, r); }
};

// Rows can be shown before their final freshness read, never used for an action.
// The display (not the exhausted Scheme cursor) owns the verifier. Token identity
// prevents a late failure or success from changing a replacement snapshot.
interface DisplayCheck {
  ready: Promise<void>;
  frame: EdFrameState;
  backend: VcTool;
  reason?: string;
  cancel?: (why: string, superseded?: boolean) => void;
}
const checking = new Map<EdBuffer, DisplayCheck>();
let staleRevision = 0;
const staleLabel = { git: 'Stale Git view; refresh with g r', jj: 'Stale jj view; refresh with g r' };
function resetDisplayCheck(b: EdBuffer) {
  const c = checking.get(b);
  if (!c) return;
  // Keep the old guard installed while its children are being stopped.
  c.cancel?.('View verification superseded', true);
  if (checking.get(b) === c) checking.delete(b);
  if (c.reason) ++staleRevision;
}
Ed.vcDisplayCheck = b => checking.get(b)?.ready;
Ed.worktreeDisplay = {
  reset: resetDisplayCheck,
  require(b) {
    const c = checking.get(b);
    if (c) fail(c.reason ?? `${c.backend === 'git' ? 'Git' : 'jj'} view verification pending; try the row again`);
  },
  verify(b, repo, read, frame) {
    resetDisplayCheck(b);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const c: DisplayCheck = { ready: promise, frame, backend: repo.vcs };
    checking.set(b, c);
    let stop: (() => void) | undefined, timer: number | undefined;
    const finish = (why?: string, superseded = false) => {
      if (!c.cancel) return;
      c.cancel = undefined;
      clearTimeout(timer);
      stop?.();
      if (why === undefined && checking.get(b) === c) { checking.delete(b); resolve(); return; }
      if (!superseded && checking.get(b) === c) {
        c.reason = `${staleLabel[c.backend]}: ${why}`;
        ++staleRevision;
        if ((frame === E.implicit || Ed.frameLive(frame)) && frame.sel?.buffer === b)
          Ed.withCommandFrame(frame, () => Ed.message(c.reason!));
        Ed.scheduleRender();
      }
      reject(new L.SchemeError('stale-view-stream', c.reason ?? why ?? 'View verification superseded', []));
    };
    c.cancel = finish;
    void promise.catch(() => {}); // Failure is reported even without an awaiting row command.
    // Let publication complete before opening any descriptor or running the next child.
    timer = setTimeout(async () => {
      try {
        const fork = Ed.forkWorktreeRepo(repo, f => { stop = f; });
        await Ed.withCommandFrame(frame, () => read(fork));
        Ed.checkWorktreeRepo(fork);
        finish();
      } catch (e) { finish(Ed.errorText(e)); }
    }, 0);
  },
};
const priorStatus = Ed.hooks.modeStatus, priorStatusKey = Ed.hooks.statusKey;
Ed.hooks.modeStatus = (b, f) => {
  const label = priorStatus?.(b, f) ?? '', c = checking.get(b);
  return c?.reason ? (label ? `${label} · ${staleLabel[c.backend]}` : staleLabel[c.backend]) : label;
};
Ed.hooks.statusKey = () => {
  const key = priorStatusKey?.() ?? '';
  return staleRevision ? `${key}:${staleRevision}` : key;
};
class Repo {
  readonly origin: Origin;
  readonly pins = new Pins();
  repo?: VcRepo;
  parent?: Repo;
  children?: Set<Repo>;
  stream?: SchemeForeign;
  view?: EdBuffer;
  binding?: EdWindow['displayBinding'];
  spent = false;
  constructor(o: Origin) { this.origin = o; }
  __print() { return '#<worktree>'; }
}
const live = new Set<Repo>();
function retire(r: Repo) {
  if (!live.delete(r)) return;
  if (r.origin.admitted === r) r.origin.admitted = undefined;
  r.parent?.children?.delete(r);
  if (r.children) for (const child of r.children) retire(child);
  if (r.stream) Ed.viewStreams.release(r.stream);
  r.pins.drop();
}
function current(r: Repo) {
  const o = r.origin;
  return live.has(r) && scope(o) && (r.view ? displays.get(r.view) === r.repo && o.frame.sel === o.win && o.frame.tab === o.tab &&
    o.win.buffer === r.view && o.win.displayBinding === r.binding && Ed.bufferLive(r.view) : atOrigin(o));
}
function check(r: Repo) {
  if (!current(r)) stale();
  permitted();
}
Ed.captureCompareOrigin = backend => capture(backend, false, 'diff');
Ed.captureLocalCompareCheck = () => {
  const o = capture('auto', false, undefined, undefined, true);
  const check = () => {
    if (o.frame !== frame() || !scope(o) || !atOrigin(o) || E.mini || E.current !== o.b) stale();
    if (Ed.host.kind === 'browser' || Ed.proc.replaying() || globalThis.EdCursors?.replaying())
      fail('Cannot compare local files in a browser or during replay');
  };
  check(); return check;
};
Ed.compareWorktreeRepo = (o, r) => {
  if (!(r instanceof Repo) || !(o instanceof Origin) || r.origin !== o || o.admitted !== r || o.kind !== 'diff' ||
      o.filter !== false || !r.repo || r.spent || o.frame !== frame()) return stale();
  check(r); Ed.checkWorktreeRepo(r.repo); return r.repo;
};
D('%worktree-origin', 'BACKEND KIND FILTER', 'Capture the issuing buffer, window, route and exact snapshot request before deferring I/O.', args => {
  arity('%worktree-origin', args, 3);
  const k = choice(args[1], kinds);
  return capture(choice(args[0], ['git', 'jj', 'auto']), filterOf(k, args[2]), k);
});
const opening = D('worktree-open', 'ROOT BACKEND', 'Open the existing resolver’s repository for this origin. A literal root must match the resolved repository.',
  () => L.signal('cannot-block', 'Opening a worktree needs a suspending editor thread'));
opening.gen = function* (args) {
  arity('worktree-open', args, 2);
  if (!L.S.canSuspendHere()) return opening(args) as SchemeValue;
  const backend = choice(args[1], ['git', 'jj', 'auto']), root = args[0];
  const o = typeof root === 'string' && root.length <= 4096 && /^(?:\/|[A-Za-z]:\/)/.test(root) ? capture(backend, false, undefined, root) : root;
  if (!(o instanceof Origin) || o.spent || o.backend !== backend || o.frame !== frame() || !scope(o) || !atOrigin(o)) return stale();
  if (live.size >= 128) return fail('Too many open worktree requests');
  const r = new Repo(o); live.add(r); o.spent = true; o.admitted = r;
  L.S.threadState!.viewFrame = o.frame;
  const admit = async () => {
    check(r);
    let dir = o.vcs?.root ?? o.from?.root ?? Ed.compile.directory(o.b);
    if (o.kind === 'blame' && !o.vcs && !o.from && o.file && !o.shared && o.files &&
        !Ed.hooks.remoteFiles?.isPath(o.file) && !o.file.startsWith('/ssh:')) {
      const source = o.files.truename(o.file);
      dir = source.slice(0, source.lastIndexOf('/')) || '/';
    }
    if (!dir) return fail(backend === 'jj' ? 'Not in a jj workspace: no directory' :
      `Not in a ${backend === 'auto' ? '' : 'git '}repository: no directory`);
    const repo = await Ed.openWorktreeRepo(dir, backend, r.pins.add, o.from);
    check(r);
    if (o.from) Ed.checkWorktreeRepo(o.from);
    if (o.path !== undefined && (Ed.hooks.remoteFiles?.isPath(o.path) || o.files!.truename(o.path) !== repo.root) ||
        backend !== 'auto' && repo.vcs !== backend) return stale();
    r.repo = repo; pinned.set(repo, r.pins);
    return r;
  };
  try {
    const promise = new Promise<void>(resolve => setTimeout(resolve, 0)).then(() => Ed.withCommandFrame(o.frame, admit));
    yield new L.S.Block(promise, 'worktree-open'); check(r); return r;
  } catch (e) { retire(r); throw e; }
};
D('%worktree-backend', 'REPO', 'Return the backend of this opened worktree.', args => {
  arity('%worktree-backend', args, 1); const r = args[0];
  if (!(r instanceof Repo) || !r.repo || r.origin.frame !== frame()) return stale();
  check(r); return L.intern(r.repo.vcs);
});
// Logs can show a loading buffer before their first Git child returns. Creating
// that display consumes the opening receipt, just as publishing consumes a page.
Ed.takeWorktreeDisplay = (origin, handle, kind, show) => {
  if (!(handle instanceof Repo) || origin !== handle.origin || handle.spent || !handle.repo ||
      handle.origin.frame !== frame() || handle.origin.kind !== kind || handle.origin.filter !== false) return stale();
  check(handle); Ed.checkWorktreeRepo(handle.repo); handle.spent = true;
  try { Ed.retainWorktreeRepo(show(handle.repo), handle.repo); }
  finally { retire(handle); }
};
D('%worktree-receipt', 'ORIGIN REPO [STREAM]', 'Require exactly the repository or snapshot issued for this command before even reading its data.', args => {
  const [o, r, stream] = args;
  if ((args.length !== 2 && args.length !== 3) || !(o instanceof Origin) || o.frame !== frame() || !(r instanceof Repo) ||
      o.admitted !== r || r.origin !== o || !r.repo || (args.length === 3 && (!r.stream || r.stream !== stream))) return stale();
  check(r); return args.length === 2 ? r : stream;
});
D('%worktree-release-origin!', 'ORIGIN', 'Release what this invocation actually opened, including on nonlocal exit.', args => {
  arity('%worktree-release-origin!', args, 1); const o = args[0];
  if (!(o instanceof Origin) || o.frame !== frame()) return stale();
  if (o.admitted) retire(o.admitted); return false;
});
class Ticket {
  readonly r: Repo; readonly kind: EdWorktreeKind; readonly filter: SchemeValue;
  constructor(r: Repo, kind: EdWorktreeKind, filter: SchemeValue) { this.r = r; this.kind = kind; this.filter = filter; }
  __print() { return '#<worktree-query>'; }
}
const sources = new WeakMap<EdViewSource, { r: Repo; source: EdWorktreeSource }>();
Ed.worktreeProviders ??= {};
Ed.worktreeView = (spec, owner) => {
  const t = spec[1];
  if (spec.length !== 2 || !(t instanceof Ticket) || t.r.origin.b !== owner || t.r.origin.frame !== frame()) return stale();
  const r = t.r, o = r.origin, repo = r.repo!;
  const factory = t.kind === 'diff' && t.filter === false ? EdSideDiffVc.panes : Ed.worktreeProviders[`${repo.vcs}:${t.kind}`];
  if (!factory) return fail(`No ${t.kind} view on ${repo.vcs}`);
  let closed = false;
  const stops = new Set<() => void>();
  const ctx: EdWorktreeContext = { repo, origin: o.b, frame: o.frame, win: o.win, request: o.kind ? o : undefined,
    check() { if (closed) stale(); check(r); Ed.checkWorktreeRepo(repo); },
    cancel() { retire(r); },
    onClose(f) { if (closed) f(); else stops.add(f); } };
  const source = factory(ctx, t.filter);
  const wrapper: EdViewSource = {
    valid: () => !closed && current(r) && (!source.valid || source.valid()),
    async read(limit, ms) {
      let page = source.readBuffered?.(limit, ms);
      if (!page) { ctx.check(); page = await source.read(limit, ms); }
      ctx.check(); // An immutable cached reply still needs a live repository to escape.
      return page;
    },
    close() { closed = true; try { source.close(); } finally { for (const f of stops) f(); stops.clear(); retire(r); } },
  };
  sources.set(wrapper, { r, source }); return wrapper;
};
D('worktree-snapshot', 'REPO KIND FILTER', 'Open a bounded stream of issued records. A command receipt is single-use and bound to its captured kind and filter.', args => {
  arity('worktree-snapshot', args, 3);
  const [r, kind, raw] = args, k = choice(kind, kinds), f = filterOf(k, raw);
  if (!(r instanceof Repo) || !r.repo || r.spent || r.origin.frame !== frame() || r.origin.kind &&
      (r.origin.kind !== k || !sameFilter(r.origin.filter, f))) return stale();
  check(r);
  let owner = r;
  if (r.origin.kind) r.spent = true;
  else {
    // A literal repository handle can serve independent snapshots. Each receives
    // its own process scope; closing one must not interrupt a sibling cursor.
    if (live.size >= 128) return fail('Too many open worktree requests');
    owner = new Repo(r.origin); owner.repo = Ed.forkWorktreeRepo(r.repo, owner.pins.add);
    ++r.pins.n; owner.pins.add(() => r.pins.drop()); pinned.set(owner.repo, owner.pins);
    owner.parent = r; (r.children ??= new Set()).add(owner); live.add(owner);
  }
  try { return owner.stream = Ed.viewStreams.open(r.origin.b, [L.intern('worktree'), new Ticket(owner, k, f)]); }
  catch (e) { retire(owner); throw e; }
});
D('%worktree-publish!', 'ORIGIN REPO STREAM . PRESENTATION', 'Publish only records from the exact request issued by this window.', args => {
  const [o, r, stream, ...presentation] = args;
  if (args.length < 3 || !(r instanceof Repo) || !(o instanceof Origin) || r.origin !== o || o.frame !== frame() || r.stream !== stream) return stale();
  const got = sources.get(Ed.viewStreams.check(stream));
  if (!got || got.r !== r || !got.source.publish || got.source.requireExhausted && !Ed.viewStreams.exhausted(stream)) return stale();
  check(r); Ed.checkWorktreeRepo(r.repo!);
  const b = got.source.publish(...presentation);
  Ed.retainWorktreeRepo(b, r.repo!); r.view = b; r.binding = o.win.displayBinding;
  return b;
});
const panes = D('%worktree-publish-panes!', 'ORIGIN REPO STREAM ROLES REVISION FOCUS', 'Open only the issued panes of this exhausted comparison, once, in its original frame.',
  () => L.signal('cannot-block', 'Opening comparison panes needs a suspending editor thread'));
panes.gen = function* (args) {
  arity('%worktree-publish-panes!', args, 6);
  if (!L.S.canSuspendHere()) return panes(args) as SchemeValue;
  const [o, r, stream, roles, revision, focus] = args;
  if (!(o instanceof Origin) || !(r instanceof Repo) || r.origin !== o || o.admitted !== r ||
      o.frame !== frame() || !r.stream || r.stream !== stream) return stale();
  const got = sources.get(Ed.viewStreams.check(stream));
  if (got?.r !== r || !got.source.publishPanes || !Ed.viewStreams.exhausted(stream)) return stale();
  check(r); Ed.checkWorktreeRepo(r.repo!); L.S.threadState!.viewFrame = o.frame;
  try { return (yield new L.S.Block(got.source.publishPanes(roles, revision, focus), 'worktree-publish-panes')) as SchemeValue; }
  finally { retire(r); }
};
D('worktree-close!', 'REPO', 'Release an unused repository handle or its snapshot. A published buffer retains its own identity pin.', args => {
  arity('worktree-close!', args, 1); const r = args[0];
  if (!(r instanceof Repo) || r.origin.frame !== frame()) return stale(); retire(r); return false;
});
D('%worktree-apply-target', 'OPERATION', 'Capture the issued row under point for one checked operation; not its printed text.', args => {
  arity('%worktree-apply-target', args, 1); permitted(); return Ed.captureWorktreeApply(args[0]);
});
Ed.blockingEditorPrimitive('%worktree-confirm-apply!', 'TOKEN OPERATION',
  'Ask about the issued hunk in its window. Return a single-use receipt for fresh device consent, or false.', args => {
    arity('%worktree-confirm-apply!', args, 2); permitted();
    return Ed.confirmWorktreeApply(args[0], args[1]);
  });
const apply = D('worktree-apply!', 'TOKEN OPERATIONS CONSENT', 'Apply a bounded enumerated plan with the host confirmation receipt for that exact selection. Consent does not grant project trust.',
  () => L.signal('cannot-block', 'Applying a worktree operation needs a suspending editor thread'));
apply.gen = function* (args) {
  arity('worktree-apply!', args, 3);
  if (!L.S.canSuspendHere()) return apply(args) as SchemeValue;
  permitted(); L.S.threadState!.viewFrame = frame();
  const edit = Ed.applyWorktree(args[0], args[1], args[2]);
  try { return (yield new L.S.Block(edit.result, 'worktree-apply!')) as SchemeValue; }
  catch (e) {
    if (edit.cancel()) fail('Git index installation was dispatched; refresh status to see its outcome');
    throw e;
  }
};
// An issued file visit and a comparison must use the bytes of the probed
// object, even if an equal-length file takes its old name during a read.
Ed.checkedWorktreeBuffer = (buffer, opened) => {
  const saved = buffer.disk?.revision;
  if (buffer.shared || buffer.excerpt || buffer.restriction || buffer.excerptList ||
      !opened || saved?.kind !== 'file' || saved.identity !== opened.identity) return stale();
  if (!buffer.modified && saved.content !== opened.content)
    return fail('The visited file changed on disk; review it before using the working buffer');
  return buffer;
};
Ed.worktreeFile = async ({ spelling, resolved, root, listed, check }, limit, created) => {
  const tree = Ed.host.files?.tree, f = frame();
  if (!tree?.checkedListedReads || !tree.readListed || !listed.referent)
    return fail('Cannot verify a rooted, bounded worktree file at this row');
  const existing = () => Ed.findLocalFile(spelling, true) ?? (spelling !== resolved ? Ed.findLocalFile(resolved, true) : null);
  const before = existing();
  check();
  const work = Ed.jobs.start({ name: `Visit ${Ed.fileLabel(spelling)}`, owner: E.current, foreground: true, quiet: true }, async job => {
    const snapshot = await tree.readListed!(resolved, listed, job.onCancel, limit, root);
    job.throwIfCancelled();
    return Ed.withCommandFrame(f, () => {
      check();
      if (!snapshot || !('rope' in snapshot) || !snapshot.diskRevision || snapshot.revision !== listed.referent || before !== existing()) return stale();
      if (before) return Ed.checkedWorktreeBuffer(before, snapshot.diskRevision);
      // The save receipt belongs to the actual rooted read, not a mutable symlink alias.
      return Ed.openLocalFile(resolved, false, () => snapshot, false, undefined, true, {
        real: resolved, created: created && ((b, retire) => created(b, snapshot, retire)),
      }) ?? stale();
    });
  });
  return Ed.jobs.wait(work);
};
const prior = Ed.hooks.bufferKilled;
Ed.hooks.bufferKilled = b => {
  resetDisplayCheck(b);
  for (const r of live) if (r.origin.b === b || r.view === b) retire(r);
  forget(b); prior?.(b);
};
Ed.onFrameEvent(({ type, frame: f }) => {
  if (type !== 'blur' || !f || Ed.frameLive(f)) return;
  for (const c of checking.values()) if (c.frame === f) c.cancel?.('issuing frame closed');
  for (const r of live) if (r.origin.frame === f) retire(r);
});
let online = Ed.sync?.state === 'online';
Ed.sync?.on('state', state => {
  if (state === 'online') online = true;
  else if (online && state === 'offline') {
    online = false; ++epoch;
    for (const c of checking.values()) c.cancel?.('session disconnected');
    for (const r of live) retire(r);
    for (const b of displays.keys()) forget(b);
  }
});
})();
