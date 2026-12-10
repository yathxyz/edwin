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
function blocking(name: string, args: string, doc: string, gen: (args: SchemeValue[]) => SchemeGen, guard?: () => void) {
  const proc = L.D<SchemeProcedure>(name, args, doc, () => {
    guard?.();
    return signal('cannot-block', `${name}: use an interactive command or the Scheme REPL`);
  });
  proc.gen = guard ? function* (args) { guard(); return yield* gen(args); } : gen;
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
function* confirm(prompt: string, b: EdBuffer, freshInputOnly = false): SchemeGen<boolean> {
  noReplay();
  const version = b.ver, frame = E.frame;
  // Do not open a prompt when called from a synchronous Scheme evaluation that cannot wait.
  yield new S.Block(Promise.resolve(), 'Babel confirmation');
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  const ask = async () => {
    if (E.frame !== frame) signal('user-error', 'The Babel confirmation belongs to another frame');
    for (;;) {
      const key = L.chr(await Ed.readChar(`${prompt} (y or n) `, cancel, undefined, undefined, freshInputOnly))!.toLowerCase();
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

const errorMessage = (e: unknown) => e instanceof Error ? e.message : Ed.errorText(e);
const io = <T>(fn: () => T): T => {
  try { return fn(); } catch (e) { return signal('file-error', errorMessage(e)); }
};
interface Target {
  target: string; canonical: string; probe: string; revision: EdWritableDiskRevision;
  b?: EdBuffer; version?: number; disk?: EdBuffer['disk']; format?: EdFileFormat;
}
function tangleTarget(source: string, named: string, output: string, readFormat: boolean, reviewed?: EdDiskFileRevision): Target {
  const target = localPath(named, H.dirname(source));
  if (target === source || target === files.truename(source)) return signal('file-error', `${target}: a note cannot tangle onto itself`);
  // Only inspect direct target entries. In particular, never canonicalize an
  // unvisited target leaf through a link in order to discover a visitor.
  const b = E.buffers.find(b => b.file === target && !b.shared);
  if (b?.modified || b?.fileCodingVersion !== undefined || b?.disk?.conflict || b?.disk?.gone)
    return signal('file-error', `${target}: save or revert the modified target before tangling`);
  if (b) {
    Ed.checkRO(b);
    if (b.textProperties?.has('read-only') && b.text !== output && Ed.planHitsReadOnlyText(b, [[0, b.text, output]]))
      return signal('file-error', `${target}: target has read-only text`);
  }
  // Even when the destination's directory does not exist yet, bind the first
  // missing component to its existing parent, not just its predicted spelling.
  let probe = target;
  while (!files.exists(H.dirname(probe))) {
    const parent = H.dirname(probe);
    if (parent === probe) return signal('file-error', `Cannot resolve tangle target ${target}`);
    probe = parent;
  }
  let format = b?.fileFormat, revision: EdWritableDiskRevision;
  if (readFormat && probe === target) {
    const read = io(() => files.readWithRevision!(target, format?.encoding, undefined, true));
    revision = read.diskRevision;
    if ('text' in read) {
      format ??= { encoding: read.encoding, bom: read.bom, eol: read.eol, binary: read.binary };
      if (b && b.text !== read.text) return signal('file-error', `${target}: visited target differs from disk`);
    } else if (b?.text) return signal('file-error', `${target}: missing target has buffer text`);
  } else {
    const now = io(() => files.diskState!(probe, true, probe === target ? reviewed : undefined));
    if (now.kind === 'other' || probe !== target && now.kind !== 'missing')
      return signal('file-error', `${probe}: not a direct tangle destination`);
    revision = now;
  }
  if (format?.binary || revision.kind === 'file' && revision.readOnly)
    return signal('file-error', `${target}: binary or read-only tangle target`);
  if (b && (probe !== target || !sameRevision(revision, b.disk?.revision ?? null)))
    return signal('file-error', `${target}: visited target changed on disk; revert it before tangling`);
  const parent = H.dirname(probe);
  const canonical = files.resolve(H.join(files.truename(parent), target.slice(parent.length).replace(/^\/+/, '')));
  return { target, canonical, probe, revision, b, version: b?.ver, disk: b?.disk, format };
}
function sameRevision(a: EdWritableDiskRevision | null, b: EdWritableDiskRevision | null) {
  if (!a || !b) return a === b;
  return a.kind === b.kind && a.parent === b.parent && (a.kind === 'missing' || b.kind === 'file' &&
    a.location === b.location && a.identity === b.identity && a.stamp === b.stamp && a.links === b.links &&
    a.content === b.content && a.permissions === b.permissions);
}
function checkVisitors(targets: readonly Target[]) {
  const paths = new Map<string, Target>(), objects = new Map<string, Target>();
  for (const t of targets) {
    paths.set(EdBabelCore.missingTangleKey(t.canonical), t);
    objects.set(t.revision.kind === 'file' ? t.revision.identity : t.revision.parent, t);
  }
  for (const b of E.buffers) {
    if (!b.file || b.shared || Ed.hooks.remoteFiles?.isPath(b.file)) continue;
    const disk = b.disk?.revision;
    let alias = paths.get(EdBabelCore.missingTangleKey(b.file));
    if (!alias && (b.modified || b.fileCodingVersion !== undefined || disk && objects.has(disk.kind === 'file' ? disk.identity : disk.parent))) {
      // A cached match may have moved elsewhere (or its inode been reused),
      // and a dirty visit may have acquired a target since its last receipt.
      // Resolve the direct entry without opening or following its leaf.
      const identity = io(() => files.entryIdentity!(b.file!));
      if (identity) alias = objects.get(identity);
      else {
        const parent = H.dirname(b.file);
        const entry = H.join(files.truename(parent), b.file.slice(parent.length).replace(/^\/+/, ''));
        alias = paths.get(EdBabelCore.missingTangleKey(entry));
      }
    }
    if (alias && alias.b !== b) signal('file-error', `${alias.target}: ambiguous target visitor ${b.name}`);
  }
}
blocking('%babel-tangle', 'text base directory note', 'Confirm and write the tangled files on the desktop. Return the written paths.', function* ([text, base, _dir, note]) {
  const b = localBuffer(), source = localPath(S.str(note));
  noReplay();
  if (source !== b.file) return signal('file-error', 'Tangle the note from its own file buffer');
  if (b.restriction) return signal('user-error', 'Widen the note before tangling all outputs');
  const version = b.ver;
  const plan = EdBabelCore.babelTanglePlan({ text: S.str(text), base: S.str(base), sourceName: source });
  if ('error' in plan) return signal('user-error', `babel-tangle: ${plan.error}`);
  if (!plan.files.length) return signal('user-error', 'No block of this note has tangle=');
  for (const [name] of plan.files) if (!EdBabelCore.literalTanglePath(name))
    return signal('file-error', `${name}: tangle target must be a literal local file name`);
  const seen = new Set<string>();
  const targets = plan.files.map(([name, output]) => {
    const item = tangleTarget(source, name, output, true), { revision, canonical } = item;
    const error = EdFileCodec.encodingError(output, item.format?.encoding ?? 'utf-8');
    if (error) return signal('file-error', `${name}: ${error}`);
    const key = EdBabelCore.missingTangleKey(canonical);
    const slot = revision.kind === 'file' ? revision.identity : revision.parent + '\0' + EdBabelCore.missingTangleKey(item.target.slice(item.probe.length));
    if (seen.has(key) || seen.has(slot)) return signal('file-error', `${name}: duplicate tangle destination`);
    seen.add(key); seen.add(slot);
    return { ...item, name, output };
  });
  checkVisitors(targets);
  if (!(yield* confirm(`Tangle into ${targets.map(t => S.write(t.canonical)).join(', ')}? This may overwrite those files.`, b, true))) return false;
  const recheck = (t: typeof targets[number], reviewed?: EdDiskFileRevision) => {
    if (!E.buffers.includes(b) || b.file !== source || b.ver !== version || b.restriction) return signal('file-error', 'The tangle source changed');
    const now = tangleTarget(source, t.name, t.output, false, reviewed);
    if (now.canonical !== t.canonical || now.probe !== t.probe || now.b !== t.b || now.version !== t.version ||
        now.disk !== t.disk || (t.b && now.format !== t.format) || !sameRevision(now.revision, t.revision))
      return signal('file-error', `${t.target}: tangle target changed during confirmation`);
  };
  // The writer checks the first file before publishing anything. Probe ownership
  // for later replacements now, after consent, before an earlier output can land.
  for (const t of targets) recheck(t, t !== targets[0] && t.revision.kind === 'file' ? t.revision : undefined);
  checkVisitors(targets);
  for (const t of targets) {
    if (t.probe === t.target) continue;
    io(() => files.tree!.mkdir(H.dirname(t.target)));
    const now = tangleTarget(source, t.name, t.output, false);
    if (now.canonical !== t.canonical || now.probe !== t.target || now.revision.kind !== 'missing' || now.b !== t.b)
      return signal('file-error', `${t.target}: tangle target changed`);
    t.probe = now.probe; t.revision = now.revision;
  }
  let adopted = false;
  for (const t of targets) {
    // Installing a previous result into its visitor can run editor callbacks.
    if (adopted) { recheck(t); checkVisitors([t]); }
    const { target, b, format, output, revision } = t;
    let receipt: EdDiskFileRevision;
    try {
      receipt = files.writeChecked!(target, output, format, revision, false, true);
    } catch (e) {
      const published = e && typeof e === 'object' && 'published' in e && e.published;
      return signal('file-error', `${target}: ${published ? 'written; reconcile the file before retrying' : 'cannot tangle'}: ${errorMessage(e)}`);
    }
    if (!b) continue;
    adopted = true;
    try {
      let expected = t.version!;
      if (b.ver !== expected) throw new Error('target visitor changed');
      if (b.text !== output) {
        Ed.flushPendingUndo(b);
        const before = Ed.snap(b), pin = b.pin;
        b.pin = Math.min(pin, before.ver);
        try {
          expected += Ed.applyLineDiff(b, output, 'disk').length;
          b.modified = true;
          if (b.ver !== expected) throw new Error('target visitor edited during adoption');
          Ed.recordUndo(b, before, false);
        }
        finally { b.pin = pin; }
      }
      if (b.ver !== expected || !E.buffers.includes(b) || b.file !== target || b.disk !== t.disk ||
          b.fileFormat !== format || b.text !== output) throw new Error('target visitor changed');
      Ed.markSaved(b);
      Ed.noteDisk(b, undefined, receipt);
    } catch (e) {
      return signal('file-error', `${target}: written but visitor update failed; reconcile before retrying: ${errorMessage(e)}`);
    }
  }
  return S.listOf(targets.map(({ target }) => target));
}, Ed.checkSaveContext);
})();
