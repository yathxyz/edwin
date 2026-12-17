/* Version-control writes requested by Scheme (docs/design/vc-writes-in-scheme.md). Scheme names one operation
   kind from the host's table (Ed.vcWriteOps, filled by host code only) and passes targets the host issued for a
   listed view, plus bounded text. The host builds every argv, words any question and takes the answer the
   operation's class needs, rechecks the approved state right before each spawn, and returns an outcome. Targets,
   plans and answers are unforgeable objects bound to their issue; none is authority by itself. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L, { intern } = L;
const frame = () => E.frame ?? E.implicit;
Ed.vcWriteOps ??= Object.create(null);
Ed.vcWriteViews ??= {};
const KINDS: readonly VcWriteKind[] = ['commit', 'ref', 'stash', 'file', 'change', 'bookmark', 'remote', 'operation'];
const TEXT_BYTES = 4096, PLANS_PER_TASK = 16, TARGETS = 256, OPTIONS = 8, OPTION_BYTES = 1024;

class Target { __print() { return '#<vc-write-target>'; } }
class Plan { __print() { return '#<vc-write-plan>'; } }
class Answer { __print() { return '#<vc-write-answer>'; } }
class Outcome {
  readonly kind: VcOutcomeKind;
  readonly text: string;
  constructor(kind: VcOutcomeKind, text: string) { this.kind = kind; this.text = bounded(text); }
  __print() { return `#<vc-outcome ${this.kind}>`; }
}
/* C0, C1, format (bidi marks and isolates, zero-width) and line or paragraph separators. */
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u, CONTROLS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const QUESTION_LENGTH = 512;
const utf8 = (c: string) => { const n = c.codePointAt(0)!; return n < 0x80 ? 1 : n < 0x800 ? 2 : n < 0x10000 ? 3 : 4; };
/* Host text as Scheme gets it: no ANSI sequence or control character but newline, a remote's own lines marked as
   the remote's, at most 4 KiB of UTF-8. */
function bounded(text: string) {
  const clean = text.toWellFormed()
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-_])?/g, '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ')
    .split('\n').map(l => l.replace(CONTROLS, '')).join('\n').replace(/^remote:/gm, '[remote]');
  let bytes = 0, end = 0;
  for (const c of clean) {
    if ((bytes += utf8(c)) > TEXT_BYTES) break;
    end += c.length;
  }
  return clean.slice(0, end);
}
/* An outcome raised inside the host; outcomeOf turns it, or any other error, into its outcome. */
const halt = (kind: VcOutcomeKind, text: string): never => { throw new L.SchemeError(`vc-write-${kind}`, text, []); };
function outcomeOf(e: unknown) {
  const kind = e instanceof L.SchemeError ? e.kind : '';
  if (Vc.untrusted(e)) return new Outcome('untrusted', Ed.errorText(e));
  if (kind.startsWith('vc-write-')) return new Outcome(kind.slice(9) as VcOutcomeKind, Ed.errorText(e));
  if (L.isQuit(e)) return new Outcome('cancelled', 'Quit');
  return new Outcome(kind === 'stale-view-stream' ? 'stale' : kind === 'user-error' ? 'refused' : 'failed', Ed.errorText(e));
}
/* A child's end: done, failed, or unknown when it may have written without finishing (killed, timed out, cut). */
function exited(x: EdProcResult): Outcome {
  if (x.timedOut || x.signal || x.truncated || x.stdoutComplete === false)
    return new Outcome('unknown', `${x.timedOut ? 'Timed out' : x.signal ? `Killed by ${x.signal}` : 'Output cut'}; the write may have happened: refresh the view`);
  if (x.error) return new Outcome('failed', x.error);
  return new Outcome(x.code === 0 ? 'done' : 'failed', x.err.trim() || x.out.trim() || `exit ${x.code}`);
}
function refusal() { const why = Ed.proc.refusal(); if (why) halt('refused', why); }

/* ---------- targets ---------- */
interface Issued { view: EdBuffer; repo: VcRepo; listing(): boolean; operand: VcWriteOperand }
const targets = new WeakMap<Target, Issued>();
function writeView(b: EdBuffer) {
  for (const read of Object.values(Ed.vcWriteViews)) { const v = read?.(b); if (v) return v; }
  return null;
}
/* The selected Git or JJ view, admitted only while its rows are verified. */
function selectedView(b: SchemeValue) {
  if (!(b instanceof Ed.Buffer) || b !== E.current || frame().sel?.buffer !== b || !Ed.bufferLive(b))
    return halt('refused', 'Expected the selected Git or JJ view');
  const v = writeView(b) ?? halt('refused', 'Not a Git or JJ view');
  Ed.worktreeDisplay.require(b); Ed.checkWorktreeRepo(v.repo);
  return v;
}
function issue([b, kind]: SchemeValue[], selection: boolean) {
  refusal();
  const k = kind instanceof L.Sym && KINDS.includes(kind.name as VcWriteKind) ? kind.name as VcWriteKind : halt('refused', 'Unknown target kind');
  const v = selectedView(b), rows = v.rows(k, selection), sel = selection ? {} : undefined;
  if (rows.length > TARGETS) halt('refused', `More than ${TARGETS} targets selected`);
  return rows.map(row => {
    const t = new Target();
    targets.set(t, { view: b as EdBuffer, repo: v.repo, listing: v.listing, operand: { ...row, kind: k, sel } });
    return t;
  });
}
/* A refusal while issuing is the caller's error; any other error keeps its kind. */
const signalled = <T>(fn: () => T) => {
  try { return fn(); } catch (e) {
    if (e instanceof L.SchemeError && e.kind.startsWith('vc-write-')) return L.signal('user-error', e.message);
    throw e;
  }
};
L.D<SchemeProcedure>('vc-write-target', 'VIEW KIND', 'The row of KIND under point in VIEW, the selected Git or JJ view, as an opaque target; #f when there is none.', args => {
  if (args.length !== 2) L.signal('wrong-number-of-arguments', 'vc-write-target', args.length);
  return signalled(() => issue(args, false)[0] ?? false);
});
L.D<SchemeProcedure>('vc-write-targets', 'VIEW KIND', 'The rows of KIND in the Visual selection of VIEW, the selected Git or JJ view, as a list of at most 256 targets.', args => {
  if (args.length !== 2) L.signal('wrong-number-of-arguments', 'vc-write-targets', args.length);
  return signalled(() => L.list(...issue(args, true)));
});

Ed.vcWriteIssuer = b => signalled(() => {
  const v = selectedView(b), at = v.listing;
  return { view: v, issue(kind, row) {
    if (!at()) L.signal('user-error', 'The view or its listing changed; nothing chosen');
    const t = new Target();
    targets.set(t, { view: b as EdBuffer, repo: v.repo, listing: at, operand: { ...row, kind } });
    return t;
  } };
});

Ed.blockingEditorPrimitive('vc-write-choose', 'VIEW KIND PROMPT [DEFAULT-TARGET]',
  'A target of KIND chosen in the minibuffer at PROMPT from what VIEW, the selected Git view, lists, DEFAULT-TARGET offered first; a typed revision is resolved by the host to one commit. #f when nothing is chosen.',
  async args => {
    if (args.length < 3 || args.length > 4) L.signal('wrong-number-of-arguments', 'vc-write-choose', args.length);
    const [b, kind, prompt, def] = args;
    try {
      refusal();
      const k = kind instanceof L.Sym && KINDS.includes(kind.name as VcWriteKind) ? kind.name as VcWriteKind : halt('refused', 'Unknown target kind');
      if (typeof prompt !== 'string' || prompt.length > 200 || CONTROL.test(prompt))
        halt('refused', 'PROMPT is one line of at most 200 characters');
      const v = selectedView(b), given = def instanceof Target ? targets.get(def) : undefined;
      if (def !== undefined && def !== false && (!given || given.view !== b || !given.listing() || given.operand.kind !== k))
        halt('refused', 'Not a target this view issued in its current listing');
      if (!v.choose) return halt('refused', `No ${k} to choose from in this view`);
      const row = await v.choose(k, prompt as string, given?.operand);
      if (!row) return false;
      if (!v.listing()) halt('refused', 'The view or its listing changed; nothing chosen');
      const t = new Target();
      targets.set(t, { view: b as EdBuffer, repo: v.repo, listing: v.listing, operand: { ...row, kind: k } });
      return t;
    } catch (e) {
      if (e instanceof L.SchemeError && e.kind.startsWith('vc-write-')) return L.signal('user-error', e.message);
      throw e;
    }
  });

/* ---------- plans ---------- */
type Busy = 'preparing' | 'idle' | 'asking' | 'running';
interface Ticket {
  plan: Plan; thread: SchemeThreadState; frame: EdFrameState; view: EdBuffer; repo: VcRepo; listing(): boolean;
  origin(): void; binding(): void; release?: () => void;
  prepared?: VcWritePrepared; question: string | null; answer?: Answer;
  /* the changed buffers listed at prepare, offered to save before the run */
  saves?: VcSaveTarget[];
  busy: Busy; cancelled: boolean; abort?: () => void;
  /* a plan of a kind that may contact a remote: one at a time per repository root, from prepare to its end */
  outward: boolean;
  /* how the plan ended while a call was using it, reported once by commit! */
  final?: Outcome;
  /* the command waiting in commit! was quit: the host says the outcome itself */
  orphaned?: boolean;
  /* the run's outcome, once commit! has it: a quit after this is said by the wrapper that caught it */
  settled?: Outcome;
}
const plans = new WeakMap<Plan, Ticket>(), live = new Set<Ticket>();
function free(t: Ticket) { live.delete(t); t.release?.(); t.release = undefined; }
function drop(t: Ticket) { plans.delete(t.plan); free(t); }
/* A plan in use ends at that use's next check, as cancelled; an unused one is gone, so a later use is refused. A use
   that set abort decides there what cancelling means: a local write already spawned runs all its children. */
function retire(t: Ticket) {
  if (t.busy === 'idle') return drop(t);
  if (t.abort) t.abort(); else t.cancelled = true;
}
function ended(t: Ticket, outcome: Outcome) { t.final = outcome; t.busy = 'idle'; free(t); }
/* The remote commands running, by the common git directory of their repository: linked work trees share its refs
   and its configuration, so that one runs at a time among them. */
const shared = new Map<string, string>();
/* Refused while another write runs in the repository (the per-root slot), or a remote command in one sharing its
   common git directory: checked before each question and run. */
function idle(t: Ticket) {
  const running = Vc.busy.get(t.repo.root) ?? (t.prepared?.shared ? shared.get(t.prepared.shared) : undefined);
  if (running) halt('refused', `${running} still runs in this repository; nothing done`);
}
/* The prompt's refusal of a key that is not fresh device input (a macro's or queued y): the user did not answer. */
const NOT_FRESH = 'Confirmation requires fresh input in this frame';
const notFresh = (e: unknown) => e instanceof L.SchemeError && e.kind === 'user-error' && Ed.errorText(e) === NOT_FRESH;
/* The issuing frame, window, input generation and view at its listing: otherwise refused. */
function bound(t: Ticket) {
  if (frame() !== t.frame || !t.listing()) halt('refused', 'The view or its listing changed; nothing done');
  try { t.origin(); } catch (e) { halt('refused', Ed.errorText(e)); }
}
/* The pinned repository is still the one on disk: otherwise stale. */
function identity(t: Ticket, recover = false) {
  if (t.cancelled && !recover) halt('cancelled', 'The plan was cancelled; nothing done');
  try { t.binding(); Ed.checkWorktreeRepo(t.repo); } catch (e) { halt('stale', Ed.errorText(e)); }
}
function ticket(p: SchemeValue, ending = false) {
  const t = p instanceof Plan ? plans.get(p) : undefined;
  if (!t || t.busy !== 'idle' || t.final && !ending) return halt('refused', 'Not an issued version-control plan (already used or retired)');
  if (L.S.threadState !== t.thread) return halt('refused', 'The plan belongs to another task');
  return t;
}
function options(v: SchemeValue) {
  const list = v === false ? [] : L.isList(v) ? L.arr(v) : halt('refused', 'OPTIONS must be a list');
  if (list.length > OPTIONS) halt('refused', `More than ${OPTIONS} options`);
  for (const x of list) {
    if (typeof x === 'boolean' || x instanceof L.Sym) continue;
    if (typeof x !== 'string' || !x.isWellFormed() || CONTROL.test(x) || x.includes('\ufffd') || [...x].reduce((n, c) => n + utf8(c), 0) > OPTION_BYTES)
      halt('refused', 'Options are symbols, booleans and text of at most 1 KiB without control characters');
  }
  return list;
}
async function prepare([b, op, operands, opts]: SchemeValue[]): Promise<SchemeValue> {
  const thread = L.S.threadState!;
  try {
    refusal();
    const v = selectedView(b), view = b as EdBuffer;
    const name = op instanceof L.Sym ? op.name : '', kind = Object.hasOwn(Ed.vcWriteOps, name) ? Ed.vcWriteOps[name] : undefined;
    if (!kind || kind.backend !== v.repo.vcs) return halt('refused', 'Unknown version-control operation for this view');
    const given = L.isList(operands) ? L.arr(operands) : [], n = kind.operands.length, more = given.length - n;
    if (kind.rest ? more < 1 || more > TARGETS : more !== 0)
      return halt('refused', `${name} takes ${n} target${n === 1 ? '' : 's'}${kind.rest ? `, then 1 to ${TARGETS} ${kind.rest} targets` : ''}`);
    const resolved = given.map((x, i) => {
      const issued = x instanceof Target ? targets.get(x) : undefined;
      const slot = i < n ? kind.operands[i] : kind.rest;
      if (!issued || issued.view !== view || issued.repo !== v.repo || !issued.listing() || !(Array.isArray(slot) ? slot.includes(issued.operand.kind) : issued.operand.kind === slot))
        return halt('refused', 'Not a target this view issued in its current listing');
      return issued.operand;
    });
    const text = options(opts);
    if ([...live].filter(t => t.thread === thread).length >= PLANS_PER_TASK) return halt('refused', `More than ${PLANS_PER_TASK} outstanding version-control plans`);
    /* One remote plan per repository root while it is prepared, asked and run (Vc.busy, once it runs): a second is
       refused before it reads anything or asks. */
    if (kind.outward && [...live].some(o => o.outward && o.repo.root === v.repo.root))
      return halt('refused', 'Another remote command is in progress in this repository; nothing done');
    /* Only an operation that may contact a remote takes the starting key; nothing else may consume it. Ed.takeFreshKey
       gives it only in the frame, window and selection it was pressed in (the view is that window's buffer); it
       counts only on this view as it is, point where it is. */
    const key = kind.outward ? Ed.takeFreshKey() : undefined;
    /* and only for the command the host dispatched that key to, the one the kind names: a command of Scheme's own
       that requests the kind is asked */
    const fresh = !!key && !!kind.command && key.command === intern(kind.command) && key.ver === view.ver && key.pt === view.pt;
    const t: Ticket = { plan: new Plan(), thread, frame: frame(), view, repo: v.repo, listing: v.listing,
      origin: Vc.origin(), binding: Vc.repoBinding(v.repo), release: Ed.holdWorktreeRepo(v.repo),
      question: null, busy: 'preparing', cancelled: false, outward: !!kind.outward };
    plans.set(t.plan, t); live.add(t);
    try {
      identity(t);
      /* cancelled while its reads run, a remote plan frees the root's remote slot at once: what it still reads it
         may finish (reads only), and it is refused when they end */
      t.abort = () => { t.cancelled = true; live.delete(t); };
      let prepared: VcWritePrepared;
      try { prepared = await kind.prepare(v.repo, resolved, text, v); } finally { t.abort = undefined; }
      identity(t); bound(t);
      if (prepared.shared) { const running = shared.get(prepared.shared); if (running) halt('refused', `${running} still runs in this repository; nothing done`); }
      const asks = prepared.class !== 'plain' && (prepared.class !== 'outward' || !fresh);
      if (asks && (!prepared.question || prepared.question.length > QUESTION_LENGTH || CONTROL.test(prepared.question)))
        halt('refused', `${name}: no one-line question of at most ${QUESTION_LENGTH} characters without control characters`);
      t.prepared = prepared; t.question = asks ? prepared.question! : null; t.busy = 'idle';
      if (prepared.save) t.saves = Vc.saveTargets(t.repo);
      return t.plan;
    } catch (e) { drop(t); throw e; }
  } catch (e) { return outcomeOf(e); }
}
async function answer([p, q]: SchemeValue[]): Promise<SchemeValue> {
  let t: Ticket;
  try { t = ticket(p); } catch { return false; }
  if (!t.question || q !== t.question || t.answer) { drop(t); return false; }
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  t.busy = 'asking'; t.abort = () => { t.cancelled = true; cancel.cancelled = true; cancel.onCancel?.(); };
  try {
    const check = () => { identity(t); bound(t); };
    check(); idle(t);
    const yes = await Ed.yesOrNo(t.question, check, true, cancel);
    check();
    /* n: declined, with no text of its own (the command says what was not done) */
    if (!yes) { ended(t, new Outcome('declined', '')); return false; }
    t.busy = 'idle'; return t.answer = new Answer();
  } catch (e) {
    ended(t, t.cancelled ? new Outcome('cancelled', 'The plan was cancelled; nothing done')
      : notFresh(e) ? new Outcome('declined', NOT_FRESH) : outcomeOf(e)); // a quit: cancelled
    return false;
  } finally { t.abort = undefined; }
}
/* Run the prepared operation as a job of its view. Every child rechecks the repository and the witness in
   beforeWrite, the last point before spawn; the window may change meanwhile, as for the native commands. A
   local write is fenced from cancellation once its first child passed beforeWrite, before Vc.start returns the
   process (killing Git mid-write leaves locks); a remote one is
   killed on cancel and ends unknown, and once it has ended the local children after it (jj's checkout update) are
   fenced to their end as well. A child the plan marks RECOVER (jj's checkout update after a remote child that
   ended by itself) runs even when a cancel came after that end (its kill then a no-op) but before Edwin saw it,
   and no cancel kills it. */
function dispatch(t: Ticket, message?: string): Promise<Outcome> {
  const prepared = t.prepared!, root = t.repo.root, result = Promise.withResolvers<Outcome>();
  let started = false, spawned = false, fence: (() => void) | undefined;
  const children = new Set<EdProc>();
  Vc.busy.set(root, prepared.name); t.busy = 'running';
  const common = prepared.shared;
  if (common) shared.set(common, prepared.name);
  const unbusy = () => { Vc.busy.delete(root); if (common) shared.delete(common); };
  let job: EdJob<void>;
  try { job = Ed.jobs.start({ name: prepared.name, owner: t.view, quiet: true }, async ctx => {
    started = true;
    t.abort = () => {
      if (fence) return; // a local write past its last check runs to its end, whether or not Vc.start has returned
      t.cancelled = true; // every later beforeWrite refuses
      for (const c of children) c.kill('KILL');
    };
    ctx.onCancel(() => t.abort?.());
    const beforeWrite = (outer?: () => Promise<void>, recover = false) => async () => {
      await outer?.();
      identity(t, recover);
      if (!await prepared.witness()) halt('stale', 'The repository changed since the plan was made; nothing done');
      identity(t, recover);
      if (!prepared.remote) fence ??= ctx.beginCommit();
    };
    /* As Vc.run, but the child counts as spawned only once Vc.start, past its own last checks, gave a process.
       KEPT bounds what is kept of an output with no bound of its own: its head, and the tail of its error output. */
    const child: VcWriteChild = async (args, opts = {}) => {
      const { input, onOut, onErr, recover, kept, ...rest } = opts, out: string[] = [], err: string[] = [];
      let outLength = 0, errLength = 0;
      const p = await Vc.start(t.repo, args, { ...rest, beforeWrite: beforeWrite(opts.beforeWrite, recover),
        onOut: s => { if (kept === undefined || outLength < kept) { out.push(s); outLength += s.length; } onOut?.(s); },
        onErr: s => {
          err.push(s); errLength += s.length;
          if (kept !== undefined && errLength > 2 * kept) { const tail = err.join('').slice(-kept); err.length = 0; err.push(tail); errLength = tail.length; }
          onErr?.(s);
        } });
      spawned = true;
      if (!recover) children.add(p);
      try {
        if (t.cancelled && prepared.remote && !recover) p.kill('KILL');
        try {
          if (input) { Vc.worktreeScopeOf?.(t.repo)?.check(); p.write(input); }
          p.closeStdin();
        } catch (e) { p.kill('KILL'); await p.exit.catch(() => {}); throw e; }
        const x = await p.exit;
        if (prepared.remote && !fence) try { fence = ctx.beginCommit(); } catch { /* cancelled first: later children are refused, but RECOVER ones */ }
        return { ...x, out: kept === undefined ? out.join('') : out.join('').slice(0, kept), err: kept === undefined ? err.join('') : err.join('').slice(-kept) };
      } finally { children.delete(p); }
    };
    try {
      const r = await prepared.run(child, message);
      result.resolve('code' in r ? exited(r) : new Outcome(r.kind, r.text));
    } catch (e) {
      result.resolve(spawned ? new Outcome('unknown', `${Ed.errorText(e)}; the write may have happened: refresh the view`) : outcomeOf(e));
    } finally { fence?.(); unbusy(); t.abort = undefined; }
  }); } catch (e) { unbusy(); throw e; }
  void job.promise.catch(() => { if (!started) { unbusy(); result.resolve(new Outcome('cancelled', 'Cancelled before it started')); } });
  return result.promise;
}
async function commit([p, decision]: SchemeValue[]): Promise<SchemeValue> {
  let t: Ticket;
  try { t = ticket(p, true); } catch (e) { return outcomeOf(e); }
  plans.delete(t.plan); // consumed before any check or wait
  committing.set(t.plan, t);
  if (t.final) return t.final;
  let handed = false;
  try {
    if (decision === false || decision === intern('cancel')) return halt('cancelled', 'Nothing done');
    if (t.question ? !t.answer || decision !== t.answer : decision !== intern('apply'))
      return halt('refused', 'The decision does not authorize this plan');
    refusal(); identity(t); bound(t); idle(t);
    if (t.saves?.length) {
      /* The save question is the host's and fresh; it saves only the buffers listed at prepare, and goes when the
         plan is retired. */
      const cancel: EdPromptCancel = { cancelled: false, onCancel: null }, files = t.saves.flatMap(x => x.file ? [x.file] : []);
      t.busy = 'asking'; t.abort = () => { t.cancelled = true; cancel.cancelled = true; cancel.onCancel?.(); };
      let saved = false;
      try { saved = await Vc.offerSave(t.repo, t.prepared!.save!, t.saves, cancel); } finally { t.abort = undefined; }
      refusal(); identity(t); bound(t); idle(t);
      /* the kind may take the host's own save into the approved state; a quit meanwhile cancels the plan */
      if (saved && t.prepared!.saved) {
        t.busy = 'asking'; t.abort = () => { t.cancelled = true; };
        try { await t.prepared!.saved(files); } finally { t.abort = undefined; }
        refusal(); identity(t); bound(t); idle(t);
      }
    }
    if (t.prepared!.message) {
      /* refused or stale before anyone writes a message for nothing; a quit meanwhile cancels the plan */
      t.busy = 'asking'; t.abort = () => { t.cancelled = true; };
      let same: boolean;
      try { same = await t.prepared!.witness(); } finally { t.abort = undefined; }
      identity(t);
      if (!same) halt('stale', 'The repository changed since the plan was made; nothing done');
      refusal(); identity(t); bound(t);
      return openMessage(t);
    }
    if (t.prepared!.remote || t.prepared!.background) { const o = background(t); handed = true; return o; }
    const outcome = t.settled = await dispatch(t);
    if (t.orphaned) await orphaned(t, outcome);
    return outcome;
  } catch (e) { return t.cancelled ? new Outcome('cancelled', 'The plan was cancelled; nothing done') : outcomeOf(e); }
  finally { if (!handed) { t.busy = 'idle'; free(t); } }
}
/* A remote write, or one the kind runs in the background (a commit whose hooks may take long), runs on once its
   command has ended, the keys taken meanwhile: commit! returns pending as it starts, and the host says the outcome,
   the views read again first after a write (after any end of a remote one). The plan leaves its task, so
   the task's end does not stop it; the repository stays held until it ends. Its job is owned by the view: when the
   view is killed or the job cancelled before git starts, nothing is written (cancelled); a remote write is killed
   (its outcome unknown); a local one (c f) that git has started runs to its end, and its outcome is said. */
function background(t: Ticket): Outcome {
  const run = dispatch(t);
  live.delete(t);
  void run.then(o => { t.busy = 'idle'; free(t); return say(t, o); }).catch(Ed.reportError).finally(() => Ed.scheduleRender());
  return new Outcome('pending', `${t.prepared!.name}… (see *vc-process*)`);
}

/* Open the plan's message in the host's buffer, in the selected window, and end the command: a command cannot wait
   for it, since keys wait while it runs. A fresh message (git commit's) is given only by a fresh C-c C-c
   (vc-message-finish) pressed in that buffer, on the text it then holds, wherever the buffer was shown meanwhile;
   any other finish is refused, not asked. Any other (jj's) by a fresh C-c C-c there, in that window, a non-fresh
   finish asked. The host then checks the plan again, runs it and says the outcome. The repository stays held while
   the message is written, so a view read again meanwhile does not close it. */
function openMessage(t: Ticket): Outcome {
  const m = t.prepared!.message!, owner = frame(), w = owner.sel!, tab = owner.tab;
  const held = Ed.holdWorktreeRepo(t.repo);
  let shown: EdBuffer | null = null, binding: unknown;
  /* a refusal here keeps the text for the next plan: a buffer whose window went can never be finished */
  const message = Vc.message({ name: m.name, text: m.text, comment: m.comment, fresh: m.fresh, beforeFinish: async (_check, msg) => {
    try {
      if (!m.fresh && (owner !== E.implicit && !Ed.frameLive(owner) || owner.sel !== w || owner.tab !== tab || w.buffer !== shown || w.displayBinding !== binding))
        L.signal('user-error', 'The message view changed; nothing done: abort it (C-c C-k), the next try starts from its text');
      m.check?.(msg);
    } catch (e) { m.keep(msg); throw e; }
  } });
  shown = w.buffer; binding = w.displayBinding;
  m.keep(null);
  void message.then(msg => msg === null ? undefined : finished(t, msg)).catch(Ed.reportError).finally(() => { held?.(); Ed.scheduleRender(); });
  return new Outcome('pending', `${t.prepared!.name} runs once its message is finished in ${m.name}`);
}
/* The message finished: the view still at its listing (unless the run needs no row of it: its witness checks what
   the run depends on), the repository the pinned one and free, then the run as commit! starts it. A message whose
   run did not end done is kept for the next plan. */
async function finished(t: Ticket, msg: string) {
  let o: Outcome;
  try {
    refusal();
    if (!t.prepared!.message!.rowless && !t.listing()) halt('refused', 'The view or its listing changed; nothing done');
    identity(t); idle(t);
    t.release = Ed.holdWorktreeRepo(t.repo); live.add(t);
    o = await dispatch(t, msg);
  } catch (e) { o = t.cancelled ? new Outcome('cancelled', 'The plan was cancelled; nothing done') : outcomeOf(e); }
  finally { t.busy = 'idle'; free(t); }
  t.prepared!.message!.keep(o.kind === 'done' ? null : msg);
  await say(t, o);
}

const arity = (name: string, args: SchemeValue[], n: number) => { if (args.length !== n) L.signal('wrong-number-of-arguments', name, args.length); };
Ed.blockingEditorPrimitive('vc-write-prepare', 'VIEW OP OPERANDS OPTIONS',
  'Plan OP of the host\'s operations on OPERANDS, targets VIEW issued in its current listing, with OPTIONS (symbols, booleans, bounded text). Reads, never writes or asks. Returns the plan, or a refused or stale outcome.',
  args => { arity('vc-write-prepare', args, 4); return prepare(args); });
L.D<SchemeProcedure>('%vc-write-question', 'PLAN', 'The exact question the host asks for PLAN, or #f when its class asks none.', args => {
  arity('%vc-write-question', args, 1);
  try { return ticket(args[0]).question ?? false; } catch { return false; }
});
Ed.blockingEditorPrimitive('%vc-write-answer', 'PLAN QUESTION',
  'Ask QUESTION, which must be PLAN\'s exact question, and take a fresh device answer. Returns a single-use answer, or #f.',
  args => { arity('%vc-write-answer', args, 2); return answer(args); });
/* An outcome no Scheme is left to say, said by the host: after done, stopped, failed or unknown (each may have
   written), after rejected (a hook that refused may have changed the index or the work tree first), and after any
   end of a remote write, the views are read again first, a refresh that fails reported;
   done, declined, cancelled and stopped (a conflict, and what to do next) are said as messages, a failed or unfinished write and a remote that was not reached or refused it
   as a process-error, the rest as user-errors. */
const wrote = (o: Outcome) => o.kind === 'done' || o.kind === 'stopped' || o.kind === 'failed' || o.kind === 'unknown';
const PROCESS: readonly VcOutcomeKind[] = ['failed', 'unknown', 'unreached', 'rejected'];
async function say(t: Ticket, o: Outcome) {
  if (wrote(o) || o.kind === 'rejected' || t.prepared!.remote) try { await t.prepared!.refresh?.(); } catch (e) { Ed.reportError(e); }
  if (o.kind === 'done') Ed.message(o.text || `${t.prepared!.name}: done`);
  else if (o.kind === 'declined' || o.kind === 'cancelled' || o.kind === 'stopped') Ed.message(o.text);
  else try { L.signal(PROCESS.includes(o.kind) ? 'process-error' : 'user-error', o.text); } catch (e) { Ed.reportError(e); }
}
/* A write that ran on after its command was quit or interrupted (a local one, once spawned, runs to its end) is said
   by the host, since no Scheme is left to do it. */
const committing = new WeakMap<Plan, Ticket>();
async function orphaned(t: Ticket, o: Outcome) { if (wrote(o)) await say(t, o); }
const commitPrimitive = Ed.blockingEditorPrimitive('vc-write-commit!', 'PLAN DECISION',
  'Consume PLAN once, recheck it and run it. DECISION is its answer, apply when it asks nothing, or #f or cancel. Returns an outcome; when the command waiting for it is quit while the write runs on, the host says the outcome. A plan that needs a message opens the host\'s message buffer and returns pending at once: the host runs it on a fresh C-c C-c there and says the outcome. A plan that contacts a remote returns pending once it starts, with the text to say then; the host says its outcome.',
  args => { arity('vc-write-commit!', args, 2); return commit(args); });
const waitCommit = commitPrimitive.gen!;
commitPrimitive.gen = function* (args) {
  try { return yield* waitCommit(args); }
  catch (e) {
    /* thrown into this task's own wait (C-g, an interrupt): the outcome has no taker left. Said here when commit! had
       it already, else by commit! once it has it. Another task's wait never touches the plan. */
    const t = args[0] instanceof Plan ? committing.get(args[0]) : undefined;
    if (t && t.thread === L.S.threadState) {
      if (t.settled) void orphaned(t, t.settled).catch(Ed.reportError);
      else t.orphaned = true;
    }
    throw e;
  }
};
L.D<SchemeProcedure>('vc-write-cancel!', 'PLAN', 'Cancel PLAN, which has not run: #t when there was such a plan of this task. A running write stops (if it contacts a remote) when its view is killed or its job cancelled.', args => {
  arity('vc-write-cancel!', args, 1);
  const t = args[0] instanceof Plan ? plans.get(args[0]) : undefined;
  if (!t || t.final || L.S.threadState !== t.thread) return false;
  retire(t); return true;
});
L.D<SchemeProcedure>('vc-outcome-kind', 'OUTCOME', 'The kind of OUTCOME, a symbol; #f when OUTCOME is not an outcome (a plan).', args => {
  arity('vc-outcome-kind', args, 1);
  return args[0] instanceof Outcome ? intern(args[0].kind) : false;
});
L.D<SchemeProcedure>('vc-outcome-text', 'OUTCOME', 'The host\'s text for OUTCOME: at most 4 KiB, no control characters but newline.', args => {
  arity('vc-outcome-text', args, 1);
  return args[0] instanceof Outcome ? args[0].text : L.signal('wrong-type-argument', 'Expected a version-control outcome', args[0]);
});

/* A plan ends with its view, its frame and its task. */
const priorKilled = Ed.hooks.bufferKilled;
Ed.hooks.bufferKilled = b => {
  for (const t of live) if (t.view === b) retire(t);
  priorKilled?.(b);
};
Ed.onFrameEvent(({ type, frame: f }) => {
  if (type !== 'blur' || !f || Ed.frameLive(f)) return;
  for (const t of live) if (t.frame === f) retire(t);
});
const cancelTask = Ed.cancelLifecycleTask, finishTask = Ed.finishLifecycleTask;
const retireTask = (state: SchemeThreadState) => { for (const t of live) if (t.thread === state) retire(t); };
Ed.cancelLifecycleTask = state => { cancelTask(state); retireTask(state); };
Ed.finishLifecycleTask = state => { finishTask(state); retireTask(state); };
})();
