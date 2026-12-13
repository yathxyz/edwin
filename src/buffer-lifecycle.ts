/* Lifecycle receipts are capabilities. Neither an operation name, a Scheme boolean,
   a mutable options vector nor the spelling of a buffer can authorize publication. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L, op = L.intern;
const fail = (why: string): never => L.signal('user-error', why);
const frame = () => E.frame ?? E.implicit;
Ed.lifecycleOps = Object.create(null);
const commands: Record<string, EdLifecycleOp> = {
  'save-buffer': 'save', 'write-file': 'save', 'save-source-at-point': 'save',
  'save-buffers-kill-terminal': 'save',
  'revert-buffer': 'revert', 'revert-buffer-with-coding-system': 'revert', 'rename-buffer': 'rename',
  'rename-visited-file': 'rename', 'kill-buffer': 'close', 'kill-current-buffer': 'close',
  'grep-edit-finish': 'grep-edit',
};
function surface(guard?: () => void) {
  const f = frame(), tab = f.tab, win = f.sel, shown = win?.buffer, binding = win?.displayBinding;
  return () => {
    if (frame() !== f || f.tab !== tab || f.sel !== win || win?.buffer !== shown || win?.displayBinding !== binding ||
        shown && !Ed.bufferLive(shown)) fail('Lifecycle command cancelled: its original window or buffer changed');
    guard?.();
  };
}
function identity(b: EdBuffer) {
  const { id, file, name, shared, sync, readOnly, excerpt, excerptList, brainBody, brainNote, saveLocalBuffer } = b;
  const incarnation = sync?.incarnation, route = b.meta?.fileIdentity, host = Ed.host, files = host.files, cwd = files?.cwd,
    asyncFiles = host.asyncFiles, storage = host.storage, privateSession = host.private, remote = Ed.hooks.remoteFiles;
  return () => {
    if (!Ed.bufferLive(b) || b.id !== id || b.file !== file || b.name !== name || b.readOnly !== readOnly || b.shared !== shared ||
        b.sync !== sync || b.sync?.incarnation !== incarnation || b.meta?.fileIdentity !== route ||
        b.excerpt !== excerpt || b.excerptList !== excerptList || b.brainBody !== brainBody || b.brainNote !== brainNote ||
        b.saveLocalBuffer !== saveLocalBuffer || Ed.host !== host || host.files !== files || files?.cwd !== cwd ||
        host.asyncFiles !== asyncFiles || host.storage !== storage || host.private !== privateSession || Ed.hooks.remoteFiles !== remote)
      fail(`${file ?? name}: lifecycle target or permissions changed`);
  };
}
function revision(b: EdBuffer) {
  const token = Ed.excerptSourceToken(b), dirty = b.modified, generation = b.dirtyGeneration, disk = b.disk,
    receipt = disk?.revision, browser = b.browserRevision, coding = b.fileCodingVersion, format = b.fileFormat;
  return () => {
    if (Ed.excerptSourceToken(b) !== token || b.modified !== dirty || b.dirtyGeneration !== generation ||
        b.disk !== disk || b.disk?.revision !== receipt || b.browserRevision !== browser || b.fileFormat !== format || b.fileCodingVersion !== coding)
      fail(`${b.file ?? b.name}: lifecycle target changed since the request`);
  };
}
interface Issue {
  def: SchemeValue; operation: EdLifecycleOp; origin: EdBuffer; prefix: boolean; reading: boolean; path?: string;
  at(): void; binding(): void; content(): void; ownerContent?: () => void;
  checkPrivateBrowserSave?: () => void;
  debuggerClosed?: () => void;
  outstanding?: Set<() => void>;
}
const callers = new WeakMap<SchemeThreadState, Issue>();
const issues = new WeakMap<EdFrameState, Issue>();
Ed.rememberLifecyclePath = (prompt, value) => {
  const thread = L.S.threadState, issued = thread && callers.get(thread);
  if (issued?.reading && issued.path === undefined && ((issued.def === op('write-file') && prompt === 'Write file: ') ||
      (issued.def === op('save-buffer') && prompt === 'File to save in: '))) {
    issued.at(); issued.binding(); issued.content(); issued.path = value;
  }
  return value;
};
Ed.beginLifecycleCommand = (def, nested, detached = false, guard, debuggerClosed) => {
  const operation = def instanceof L.Sym && Object.hasOwn(commands, def.name) ? commands[def.name] : undefined;
  if (!operation) return;
  const f = frame(), prior = issues.get(f);
  const reuse = nested && !guard && prior && !prior.debuggerClosed && prior.def === def;
  const origin = E.current;
  // The display facade can outlive a reloaded owner, including a byte-identical reload.
  const owner = origin.excerpt?.source;
  const host = Ed.host;
  const checkPrivateBrowserSave = !reuse && host.kind === 'browser' && host.private && host.allowPrivateBrowserWrites === true &&
    (def === op('save-buffer') || def === op('write-file')) ? () => {
      if (Ed.host !== host || !host.private || host.allowPrivateBrowserWrites !== true)
        fail('Private browser save permission changed; save again');
    } : undefined;
  if (!reuse && !guard && operation === 'close') guard = Ed.hooks.captureCloseGuard?.(origin);
  const issue: Issue = reuse ? prior : { def, operation, origin, prefix: E.prefixArg != null, reading: true,
    at: surface(guard), binding: identity(origin), content: revision(origin), checkPrivateBrowserSave,
    ownerContent: owner && revision(owner) || undefined };
  if (!reuse && !detached) issues.set(f, issue);
  const check = () => {
    issue.at(); issue.binding();
    issue.checkPrivateBrowserSave?.();
    if (issue.origin !== E.current) fail('Lifecycle command cancelled: its issuing buffer changed');
    if (operation === 'save') {
      if (origin.excerpt) Ed.checkExcerptSave(origin);
      else if (origin.excerptList) Ed.checkListSave(origin);
    }
    issue.content(); issue.ownerContent?.();
  };
  return {
    savingProjection: operation === 'save' && !!(origin.excerpt || origin.excerptList),
    check,
    doneReading(args) {
      issue.reading = false;
      const target = args[0];
      if (debuggerClosed && (def === op('kill-current-buffer') || target === undefined || target === false ||
          target === origin || target === origin.name)) issue.debuggerClosed = debuggerClosed;
    },
    bind(state) {
      const previous = callers.get(state); callers.set(state, issue);
      return () => { if (previous) callers.set(state, previous); else callers.delete(state); };
    },
    formatting: def === op('save-buffer') && !origin.excerptList && !Ed.listLanguageDisplay(origin) ? {
      source: owner ?? origin, check,
      changed() { issue.content = revision(origin); if (owner) issue.ownerContent = revision(owner); },
    } : undefined,
    end: reuse || detached ? undefined : () => {
      if (prior) issues.set(f, prior); else issues.delete(f);
      if (issue.outstanding) for (const stop of issue.outstanding) stop();
    },
  };
};
class Plan { __print() { return '#<buffer-lifecycle-plan>'; } }
class Answer { __print() { return '#<buffer-lifecycle-decision>'; } }
type Ticket = { action: EdLifecycleAction; ctx: EdLifecycleContext; answer?: Answer; asking?: boolean;
  owner: object; issue?: Issue; label: string; operation: EdLifecycleOp; release(cancel: boolean): void };
const plans = new WeakMap<Plan, Ticket>();
const main = L.S.threadState!, tasks = new WeakMap<object, Set<() => void>>(), retired = new WeakSet<object>();
// Direct dispatch shares the permanent evaluator. Allocate a distinct owner only
// if the command actually takes a receipt or schedules a lifecycle continuation.
let direct: object | null | undefined;
const ownerOf = (thread: SchemeThreadState) => thread === main && direct !== undefined ? (direct ??= {}) : thread;
function retire(owner: object) {
  retired.add(owner);
  const member = tasks.get(owner);
  if (member) { tasks.delete(owner); for (const stop of member) stop(); }
}
Ed.cancelLifecycleTask = retire;
Ed.finishLifecycleTask = thread => { if (tasks.has(thread)) retire(thread); };
Ed.callDirectCommand = (proc, args) => {
  if (L.S.threadState !== main) return L.callProc(proc, args);
  const previous = direct; direct = null;
  try {
    const result = L.callProc(proc, args), owner = direct as object | null;
    if (owner) {
      if (result && typeof (result as Promise<unknown>).then === 'function')
        return Promise.resolve(result).finally(() => retire(owner));
      retire(owner);
    }
    return result;
  } catch (e) { if (direct) retire(direct); throw e; }
  finally { direct = previous; }
};
L.hooking.invoke = (f, args) => direct === undefined && L.S.threadState === main
  ? Ed.callDirectCommand(L.toFn(f), args ?? []) : L.apply(f, args);
function ticket(p: SchemeValue) {
  const t = p instanceof Plan && plans.get(p);
  if (!t) return fail('Expected an issued lifecycle plan (already used or retired)');
  const thread = L.S.threadState, issued = thread && callers.get(thread);
  if (issued !== t.issue) return fail('Lifecycle plan belongs to a different request');
  if (ownerOf(thread!) !== t.owner) return fail('Lifecycle plan belongs to a different task');
  return t;
}
// Plain (non-suspending) Scheme may compose (save-buffer) with (kill-emacs).
// Hold exit behind the *running command*, never behind a speculative prepare.
const saves = new WeakMap<EdFrameState, Set<Promise<() => void>>>();
Ed.afterIssuedSaves = (f, exit) => {
  const pending = saves.get(f);
  if (!pending?.size) return exit();
  return Promise.all(pending).then(checks => {
    if (frame() !== f || pending.size) return fail('Frame or pending saves changed before exit');
    for (const check of checks) check();
    return exit();
  });
};
L.D<SchemeProcedure>('%buffer-lifecycle-save-result', 'BUFFER RESULT', 'Hold termination until this running save completes.', ([b, result]) => {
  if (!(b instanceof Ed.Buffer)) return fail('Expected a save buffer');
  if (!(result instanceof Promise)) return result;
  const f = frame(), sources = b.excerptList?.sources() ?? [b.excerpt?.source ?? b];
  let pending = saves.get(f); if (!pending) saves.set(f, pending = new Set());
  const receipt = result.then(() => {
    const checks = sources.map(source => {
      const owner = identity(source), saved = revision(source);
      return () => { owner(); saved(); if (Ed.lifecycleDirty(source)) fail(`${source.name}: not saved; not exiting`); };
    });
    return () => { for (const check of checks) check(); };
  });
  pending.add(receipt);
  const release = () => { pending.delete(receipt); };
  void receipt.then(release, release);
  return result;
});
function count(args: SchemeValue[], n: number, name: string) {
  if (args.length !== n) L.signal('wrong-number-of-arguments', name, args.length);
}
// Direct callers receive a promise only for real I/O. A suspending Scheme caller
// waits at the primitive instead, and keeps its owner on the original thread.
function primitive(name: string, params: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue | Promise<SchemeValue>) {
  const f = L.D<SchemeProcedure>(name, params, doc, fn);
  f.gen = function* (args) {
    const r = fn(args);
    return (r instanceof Promise && L.S.canSuspendHere() ? yield new L.S.Block(r, name) : r) as SchemeValue;
  };
}
primitive('buffer-lifecycle-prepare', 'BUFFER OP OPTIONS', 'Prepare one operation on a live buffer and its resolved backend. No writes or questions.', args => {
  count(args, 3, 'buffer-lifecycle-prepare');
  const [b, sym, options] = args;
  Ed.checkSaveContext();
  if (!(b instanceof Ed.Buffer) || !Ed.bufferLive(b) || b.minibuf) return fail('Lifecycle requires a live ordinary buffer (not its name)');
  const kind = sym instanceof L.Sym ? sym.name as EdLifecycleOp : undefined, prepare = kind && Ed.lifecycleOps[kind];
  if (!prepare || !kind) return fail('Unknown buffer lifecycle operation');
  const thread = L.S.threadState, issue = thread ? callers.get(thread) : undefined;
  const at = issue?.at ?? surface(), binding = identity(b), content = revision(b);
  if (issue) {
    issue.at(); issue.binding(); issue.content(); issue.ownerContent?.();
    if (issue.operation !== kind) return fail('Lifecycle operation differs from the issued command');
    if (b !== issue.origin && issue.def !== op('kill-buffer')) return fail('Lifecycle command target differs from its issuing buffer');
  }
  const owner = ownerOf(thread!), task = owner === main ? undefined : owner;
  if (retired.has(owner)) return fail('Lifecycle task cancelled');
  const p = new Plan(), label = b.file ?? b.name;
  let released = false, cleanups: (() => void)[] | undefined;
  const stop = () => release(true);
  const release = (cancel: boolean) => {
    if (released) return;
    released = true; plans.delete(p); if (task) tasks.get(task)?.delete(stop); issue?.outstanding?.delete(stop);
    const readers = cleanups; cleanups = undefined;
    if (cancel && readers) for (const fn of readers) try { fn(); } catch (e) { Ed.reportError(e); }
  };
  if (task) {
    let member = tasks.get(task); if (!member) tasks.set(task, member = new Set());
    if (member.size >= 64) return fail('Too many outstanding buffer lifecycle plans');
    member.add(stop);
  }
  if (issue) (issue.outstanding ??= new Set()).add(stop);
  const checkOwner = () => {
    if (released) return fail(`${label}: lifecycle request retired or cancelled`);
    at(); binding();
    issue?.checkPrivateBrowserSave?.();
  };
  const checkBinding = () => { Ed.checkSaveContext(); checkOwner(); };
  const ctx: EdLifecycleContext = { interactive: !!issue, origin: issue?.origin ?? E.current, command: issue && L.cmdName(issue.def),
    selectedPath: issue?.path, prefix: issue?.prefix ?? false, checkBinding, check() { checkBinding(); content(); },
    debuggerClosed: issue && !issue.reading && issue.origin === b ? issue.debuggerClosed : undefined,
    checkPrivateBrowserSave: issue?.checkPrivateBrowserSave,
    checkTransaction: kind === 'grep-edit' ? () => { checkOwner(); content(); } : undefined,
    review: Ed.hooks.captureLifecycleReview?.(),
    forBuffer(target) {
      checkBinding();
      const owner = identity(target), dirty = revision(target);
      const bound = () => { checkBinding(); owner(); };
      return { ...ctx, origin: target, checkBinding: bound, check() { bound(); dirty(); } };
    },
    onCancel(fn) { if (released) fn(); else (cleanups ??= []).push(fn); } };
  const accept = (action: EdLifecycleAction) => {
    ctx.check(); plans.set(p, { ctx, label, owner, issue, operation: kind, action, release }); return p;
  };
  try {
    ctx.check();
    const r = prepare(b, options, ctx);
    if (r instanceof Promise) return r.then(accept).catch(e => { stop(); throw e; });
    return accept(r);
  } catch (e) { stop(); throw e; }
});
primitive('%buffer-lifecycle-question', 'PLAN', 'Return the exact question issued for PLAN, or #f for an unambiguous operation.', args => {
  count(args, 1, '%buffer-lifecycle-question'); const t = ticket(args[0]);
  try { t.ctx.check(); return t.action.question ?? false; }
  catch (e) { t.release(true); throw e; }
});
primitive('%buffer-lifecycle-answer', 'PLAN QUESTION', 'Read a fresh physical decision to the exact host-issued question.', async args => {
  count(args, 2, '%buffer-lifecycle-answer'); const t = ticket(args[0]), q = t.action.question;
  try {
    if (!q || args[1] !== q || t.asking || t.answer) return fail('Question does not match the pending lifecycle decision');
    t.ctx.check(); t.asking = true;
    const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
    t.ctx.onCancel(() => { cancel.cancelled = true; cancel.onCancel?.(); });
    const yes = await (t.ctx.review ? t.ctx.review(q, t.ctx.check, cancel) : Ed.yesOrNo(q, t.ctx.check, true, cancel));
    if (!yes) { t.release(true); return fail(`${t.label} ${t.operation === 'save' ? 'not saved' : 'unchanged'}`); }
    t.ctx.check(); return t.answer = new Answer();
  } catch (e) { t.release(true); throw e; }
});
primitive('buffer-lifecycle-commit!', 'PLAN DECISION', 'Consume PLAN once. Only a fresh decision for this exact question can authorize a reviewed operation.', args => {
  count(args, 2, 'buffer-lifecycle-commit!'); const [p, decision] = args, t = ticket(p);
  plans.delete(p as Plan); // consume before validating, running hooks, waiting or dispatching
  try {
    if (decision === false || decision === op('cancel')) { t.release(true); return false; }
    if (t.action.question ? !t.answer || t.answer !== decision : decision !== op('apply'))
      return fail('Lifecycle decision does not authorize the issued change');
    t.ctx.check();
    const result = t.action.commit();
    if (result && typeof (result as Promise<unknown>).then === 'function')
      return Promise.resolve(result).then(v => { t.release(false); return v ?? false; }, e => { t.release(true); throw e; }) as Promise<SchemeValue>;
    t.release(false); return result ?? false;
  } catch (e) { t.release(true); throw e; }
});
// A direct (non-suspending) Scheme call may compose promises from an I/O backend.
// Memory operations remain synchronous, including kill-buffer in cleanup hooks.
const then = L.D<SchemeProcedure>('%buffer-lifecycle-then', 'RESULT PROCEDURE', 'Continue a lifecycle read or question on its result.', ([value, proc]) => {
  if (!(value instanceof Promise)) return L.apply(proc, [value]);
  const thread = L.S.threadState!, owner = ownerOf(thread), issue = callers.get(thread);
  if (owner !== main && !tasks.has(owner)) tasks.set(owner, new Set());
  return value.then(v => {
    if (retired.has(owner)) return fail('Lifecycle task retired before its continuation');
    const previous = L.S.switchTo(thread), scope = direct, outer = callers.get(thread);
    if (thread === main) direct = owner === main ? undefined : owner;
    if (issue) callers.set(thread, issue); else callers.delete(thread);
    try { return L.apply(proc, [v]); }
    finally {
      if (outer) callers.set(thread, outer); else callers.delete(thread);
      direct = scope; L.S.switchTo(previous);
    }
  });
});
then.gen = function* ([value, proc]) {
  if (!L.S.canSuspendHere()) return then([value, proc]);
  const resolved = value instanceof Promise ? (yield new L.S.Block(value, '%buffer-lifecycle-then')) as SchemeValue : value;
  return yield* L.S.applyG(L.toFn(proc), [resolved]);
};
})();
