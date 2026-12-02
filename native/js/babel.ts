/// <reference path="../../src/babel-core.d.ts" />
/* Standalone desktop Babel. The server retains its own file and process authority; this adapter
   is not loaded in an attached frame. */
(function () {
'use strict';
const L = globalThis.L, S = L.S, Ed = globalThis.Ed, E = Ed.E, H = globalThis.EdNativeHost;
const files = Ed.host.files!;
const { signal } = L;

EdBabelCore.install<SchemeValue>(L);

function localPath(name: string, base?: string) {
  if (Ed.hooks.remoteFiles?.isPath(name)) signal('file-error', `Babel cannot use an SSH path on this machine: ${name}`);
  return files.resolve(base && name !== '~' && !name.startsWith('~/') ? H.join(base, name) : name);
}
function localBuffer() {
  const b = E.current;
  if (b.shared || b.brainNote || b.brainBody) signal('user-error', 'Babel in standalone Edwin needs a local buffer');
  if (b.file) localPath(b.file);
  return b;
}
function noReplay() {
  // The desktop TypeScript project does not include the core cursor module.
  const globals: typeof globalThis & { EdCursors?: { replaying(): boolean } } = globalThis;
  if (Ed.proc.replaying() || globals.EdCursors?.replaying()) signal('user-error', 'Babel cannot run code or write files during replay');
}
function blocking(name: string, args: string, doc: string, gen: (args: SchemeValue[]) => SchemeGen) {
  L.D<SchemeProcedure>(name, args, doc, () => signal('cannot-block', `${name}: use an interactive command or the Scheme REPL`)).gen = gen;
}

/* Keep the Scheme engine callable as an ordinary procedure, including inside a live Scheme evaluation.
   From the command loop the same procedure runs on the local evaluator so it can wait and unwind on C-g. */
L.D('%babel-localize', 'name', 'Run this Babel procedure on the local desktop evaluator.', ([name]: SchemeValue[]) => {
  const proc = L.toFn(name), nm = L.cmdName(name);
  const wrapper = L.D<SchemeProcedure>(nm, proc.params ?? '', proc.doc ?? '', args => EdSchemeDev.callLocally(proc, args));
  wrapper.interactive = proc.interactive;
  wrapper.gen = function* (args) { return yield* S.applyG(proc, args); };
  return name;
});

L.D('%babel-expand-home', 'path', 'Expand a local path with a leading tilde.', ([name]: SchemeValue[]) => localPath(S.str(name)));
L.D('%babel-local-directory', 'directory', 'Resolve a Babel block directory on this machine.', ([dir]: SchemeValue[]) => {
  const b = localBuffer(), base = b.file ? H.dirname(localPath(b.file)) : files.cwd;
  return L.absent(dir) ? base : localPath(S.str(dir), base);
});
L.D('%babel-local-prepare', 'silent', 'Check that a local block may run and store its result.', ([silent]: SchemeValue[]) => {
  noReplay();
  const b = localBuffer();
  if (!L.truthy(silent)) Ed.checkRO(b);
  return S.UNSPEC;
});
function* confirm(prompt: string, b: EdBuffer): SchemeGen<boolean> {
  noReplay();
  const version = b.ver, frame = E.frame;
  // Do not open a prompt when called from a synchronous Scheme evaluation that cannot wait.
  yield new S.Block(Promise.resolve(), 'Babel confirmation');
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  const ask = async () => {
    if (E.frame !== frame) signal('user-error', 'The Babel confirmation belongs to another frame');
    for (;;) {
      const key = L.chr(await Ed.readChar(`${prompt} (y or n) `, cancel))!.toLowerCase();
      if (key === 'y' || key === 'n') return key === 'y';
      Ed.ding();
    }
  };
  try {
    let pending: Promise<boolean>;
    if (S.threadState?.liveEvaluation && S.threadState.canSuspend) {
      // A background live evaluation doesn't own the key reader. A foreground call
      // does: deferring its prompt until the command returns would deadlock it.
      const { promise, resolve, reject } = Promise.withResolvers<boolean>();
      Ed.deferCommand(async () => {
        if (cancel.cancelled) return;
        try { resolve(await ask()); } catch (e) { reject(e); }
      });
      pending = promise;
    } else pending = ask();
    const answer = yield new S.Block(pending, 'Babel confirmation');
    if (answer && (E.frame !== frame || b.ver !== version || !E.buffers.includes(b)))
      signal('user-error', 'The note or frame changed during Babel confirmation; run the command again');
    return answer === true;
  } finally {
    cancel.cancelled = true;
    cancel.onCancel?.();
  }
}
blocking('%babel-local-confirm', 'scope', 'Confirm explicitly running source code from this buffer on this machine.', function* ([scope]) {
  const b = localBuffer();
  const label = S.str(scope).replace(/[\r\n\x00-\x1f\x7f-\x9f]/g, ' ');
  return yield* confirm(`Run ${label} from ${S.write(b.name)} on this machine? Only run code you trust.`, b);
});
blocking('%babel-note-buffer', 'file', 'Open a local note for babel-run, without selecting its buffer.', function* ([file]) {
  const p = localPath(S.str(file));
  if (!files.exists(p)) signal('file-error', `No such local note: ${p}`);
  yield new S.Block(Promise.resolve(), 'opening a local note');
  const b = (yield new S.Block(Promise.resolve(Ed.openLocalFile(p, false)), 'opening a local note')) as EdBuffer | null;
  return b || signal('file-error', `Cannot open local note: ${p}`);
});

const sameFile = (a: string, b: string) => files.truename(a) === files.truename(b) || !!files.sameFile?.(a, b);
function tangleTarget(source: string, named: string) {
  const target = localPath(named, H.dirname(source));
  if (sameFile(source, target)) signal('file-error', `${target}: a note cannot tangle onto itself`);
  const b = Ed.findLocalFile(target) ?? E.buffers.find(b => b.file && !b.shared && !Ed.hooks.remoteFiles?.isPath(b.file) && sameFile(b.file, target));
  if (b?.modified) signal('file-error', `${target}: save or revert the modified buffer before tangling`);
  if (b) Ed.checkRO(b);
  return { target, b };
}
blocking('%babel-tangle', 'text base directory note', 'Confirm and write the tangled files on the desktop. Return the written paths.', function* ([text, base, _dir, note]) {
  const b = localBuffer(), source = localPath(S.str(note));
  noReplay();
  const plan = EdBabelCore.babelTanglePlan({ text: S.str(text), base: S.str(base) });
  if ('error' in plan) return signal('user-error', `babel-tangle: ${plan.error}`);
  if (!plan.files.length) return signal('user-error', 'No block of this note has tangle=');
  const targets = plan.files.map(([name]) => files.truename(tangleTarget(source, name).target));
  if (!(yield* confirm(`Tangle into ${targets.map(p => S.write(p)).join(', ')}? This may overwrite those files.`, b))) return false;
  // Validate all paths again after the prompt, before writing any of them.
  const ready = plan.files.map(([name, output], i) => {
    const { target, b } = tangleTarget(source, name);
    if (files.truename(target) !== targets[i]) signal('file-error', `${target}: tangle target changed during confirmation`);
    return { target, b, output };
  });
  for (const { target, b, output } of ready) {
    try {
      files.tree?.mkdir(H.dirname(target));
      Ed.Store.set(target, output, b?.fileFormat);
    } catch (e) { signal('file-error', `Cannot tangle ${target}: ${Ed.errorText(e)}`); }
    if (!b) continue;
    if (b.text !== output) {
      Ed.flushPendingUndo(b);
      const before = Ed.snap(b), pin = b.pin;
      b.pin = Math.min(pin, before.ver);
      try { Ed.applyLineDiff(b, output, 'disk'); b.modified = true; Ed.recordUndo(b, before, false); }
      finally { b.pin = pin; }
    }
    Ed.markSaved(b);
    Ed.noteDisk(b);
  }
  return S.listOf(ready.map(({ target }) => target));
});
})();
