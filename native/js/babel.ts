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
function tangleTarget(source: string, named: string, readFormat: boolean) {
  const target = localPath(named, H.dirname(source));
  if (sameFile(source, target)) signal('file-error', `${target}: a note cannot tangle onto itself`);
  const b = Ed.findLocalFile(target) ?? E.buffers.find(b => b.file && !b.shared && !Ed.hooks.remoteFiles?.isPath(b.file) && sameFile(b.file, target));
  if (b?.modified) signal('file-error', `${target}: save or revert the modified buffer before tangling`);
  if (b) Ed.checkRO(b);
  if (b && b.file !== target) signal('file-error', `${target}: use the target's visited spelling`);
  // truename falls back to the lexical spelling of a missing path. Resolve the
  // nearest existing ancestor instead, including for a not-yet-created subdirectory.
  let ancestor = target;
  while (!files.exists(ancestor)) {
    const parent = H.dirname(ancestor);
    if (parent === ancestor) return signal('file-error', `Cannot resolve tangle target ${target}`);
    ancestor = parent;
  }
  const canonical = files.truename(ancestor) + target.slice(ancestor.length);
  let revision: EdWritableDiskRevision | null = null, format = b?.fileFormat;
  if (files.exists(H.dirname(target))) {
    if (readFormat && !b) {
      const read = files.readWithRevision!(target);
      revision = read.diskRevision;
      if ('text' in read) format = { encoding: read.encoding, bom: read.bom, eol: read.eol, binary: read.binary };
    } else {
      const now = files.diskState!(target);
      if (now.kind === 'other') return signal('file-error', `${target}: not a regular file`);
      revision = now;
    }
  }
  if (format?.binary || revision?.kind === 'file' && revision.readOnly)
    return signal('file-error', `${target}: binary or read-only tangle target`);
  if (b && !sameRevision(revision, b.disk?.revision ?? null))
    return signal('file-error', `${target}: visited target changed on disk; revert it before tangling`);
  return { target, canonical, b, format, revision };
}
function sameRevision(a: EdWritableDiskRevision | null, b: EdWritableDiskRevision | null) {
  if (!a || !b) return a === b;
  return a.kind === b.kind && a.parent === b.parent && (a.kind === 'missing' || b.kind === 'file' &&
    a.location === b.location && a.identity === b.identity && a.content === b.content && a.permissions === b.permissions);
}
blocking('%babel-tangle', 'text base directory note', 'Confirm and write the tangled files on the desktop. Return the written paths.', function* ([text, base, _dir, note]) {
  const b = localBuffer(), source = localPath(S.str(note));
  noReplay();
  const plan = EdBabelCore.babelTanglePlan({ text: S.str(text), base: S.str(base), sourceName: source });
  if ('error' in plan) return signal('user-error', `babel-tangle: ${plan.error}`);
  if (!plan.files.length) return signal('user-error', 'No block of this note has tangle=');
  for (const [name] of plan.files) if (!EdBabelCore.literalTanglePath(name))
    return signal('file-error', `${name}: tangle target must be a literal local file name`);
  const seen = new Set<string>();
  const targets = plan.files.map(([name, output]) => {
    const item = tangleTarget(source, name, true), { revision, canonical } = item;
    const error = EdFileCodec.encodingError(output, item.format?.encoding ?? 'utf-8');
    if (error) return signal('file-error', `${name}: ${error}`);
    const key = revision?.kind === 'file' ? 'file:' + revision.identity : EdBabelCore.missingTangleKey(canonical);
    if (seen.has(key) || revision?.kind === 'missing' && seen.has(revision.parent)) return signal('file-error', `${name}: duplicate tangle destination`);
    seen.add(key);
    if (revision?.kind === 'missing') seen.add(revision.parent);
    return { ...item, name, output };
  });
  if (!(yield* confirm(`Tangle into ${targets.map(t => S.write(t.canonical)).join(', ')}? This may overwrite those files.`, b))) return false;
  if (b.file !== source) return signal('file-error', 'The tangle source moved during confirmation');
  for (const t of targets) {
    const now = tangleTarget(source, t.name, false);
    if (now.canonical !== t.canonical || now.b !== t.b || (t.b && now.format !== t.format) || !sameRevision(now.revision, t.revision))
      return signal('file-error', `${t.target}: tangle target changed during confirmation`);
  }
  for (const t of targets) {
    if (t.revision) continue;
    files.tree!.mkdir(H.dirname(t.target));
    const now = tangleTarget(source, t.name, false);
    if (now.canonical !== t.canonical || now.revision?.kind !== 'missing') return signal('file-error', `${t.target}: tangle target changed`);
    t.revision = now.revision;
  }
  for (const { target, b, format, output, revision } of targets) {
    let receipt: EdDiskFileRevision;
    try {
      receipt = files.writeChecked!(target, output, format, revision!);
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
    Ed.noteDisk(b, undefined, receipt!);
  }
  return S.listOf(targets.map(({ target }) => target));
});
})();
