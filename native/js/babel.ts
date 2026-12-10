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
function* confirm(prompt: string, b: EdBuffer, diff?: string): SchemeGen<boolean> {
  noReplay();
  const version = b.ver, frame = E.frame;
  // Do not open a prompt when called from a synchronous Scheme evaluation that cannot wait.
  yield new S.Block(Promise.resolve(), 'Babel confirmation');
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  const ask = async () => {
    if (E.frame !== frame) signal('user-error', 'The Babel confirmation belongs to another frame');
    if (diff !== undefined) {
      const preview = Ed.aiRewritePreview(diff, '*Babel Save Review*', true);
      try {
        return /^(y|yes)$/i.test((await Ed.readMini(prompt + ' (yes or no; PgUp/PgDn to review) ', '', null,
          { cancel, onKey: preview.key })).trim());
      } finally { preview.close(); }
    }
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

/* Save-triggered output has less authority than explicit tangle: one named entry inside the
   note directory, with an existing parent and a checked baseline. No hooks or note code run
   on the output; the only producer below is a receipt from an explicit source save. */
if (!files.readWithRevision || !files.diskState || !files.replaceCheckedEntry || !files.sameFile) return;
interface Binding {
  b: EdBuffer; file: string; source: string; base: string; named: string; path: string;
  accepted: EdWritableDiskRevision; original: string; format: EdFileFormat;
}
type Saved = { text: string; revision: EdDiskFileRevision; plans: Map<string, BabelTanglePlan> };
const owners = new Map<EdBuffer, Set<Binding>>();
const pending = new Map<Binding, { input: Saved; output?: string }>();
const utf8: EdFileFormat = { encoding: 'utf-8', bom: false, eol: 'lf', binary: false };
const fail = (why: string): never => signal('file-error', `Babel on save: ${why}`);
function actual(path: string) {
  if (files.exists(path)) return files.truename(path);
  // truename of an absent file on the desktop is its spelling, not its resolved parent.
  return H.join(files.truename(H.dirname(path)), path.slice(path.lastIndexOf('/') + 1));
}
function sameRevision(a: EdDiskRevision | undefined, b: EdWritableDiskRevision) {
  return a?.kind === b.kind && a.parent === b.parent && (a.kind === 'missing' || b.kind === 'file' &&
    a.location === b.location && a.identity === b.identity && a.content === b.content && a.permissions === b.permissions);
}
function sourceBuffer() {
  noReplay();
  const b = localBuffer();
  if (!b.file || b.excerpt || b.excerptList || Ed.listLanguageDisplay(b) || b.saveLocalBuffer ||
      !E.buffers.includes(b) || !Ed.modeChain(b.mode).includes('markdown-mode'))
    fail('visit the actual local Markdown note');
  return b;
}
function targetPath(file: string, source: string, named: string) {
  if (actual(file) !== source) fail('the note path changed');
  const path = actual(localPath(named, H.dirname(file))), root = H.dirname(source);
  if (sameFile(file, path)) fail(`${path}: a note cannot tangle onto itself`);
  if (!path.startsWith(root.endsWith('/') ? root : root + '/')) fail(`${path}: outside the note directory`);
  return path;
}
function pathStillBound(a: Binding) {
  if (Ed.host.files !== files || a.b.shared || !a.b.file || localPath(a.b.file) !== a.file || !E.buffers.includes(a.b) ||
      !Ed.modeChain(a.b.mode).includes('markdown-mode') || targetPath(a.file, a.source, a.named) !== a.path)
    fail(`${a.path}: source or target path changed`);
}
// Missing entries have no inode; conservatively reserve case/normalization aliases as well.
// Both names are canonical (including the resolved parent of an absent file).
function sameEntry(a: string, b: string) {
  return a === b || files.sameFile!(a, b) ||
    a.normalize().toUpperCase() === b.normalize().toUpperCase() && !files.exists(a) && !files.exists(b);
}
function checkOwnership(file: string, path: string, self?: Binding) {
  // Traverse only armed edges. Same-file checks include inode aliases, not just canonical strings.
  const edges: Binding[] = [];
  for (const set of owners.values()) for (const edge of set) {
    if (edge === self) continue;
    if (sameEntry(edge.path, path)) fail(`${path}: already owned by ${edge.source}`);
    edges.push(edge);
  }
  const source = actual(file), walk = [path], seen = new Set<Binding>();
  while (walk.length) {
    const from = walk.pop()!;
    if (sameEntry(from, source)) fail(`${path}: cycle in armed tangles`);
    for (const edge of edges) if (!seen.has(edge) && sameEntry(edge.source, from)) {
      seen.add(edge); walk.push(edge.path);
    }
  }
}
function planned(plan: BabelTanglePlan, file: string, named: string, path: string) {
  if ('error' in plan) return fail(plan.error);
  let output: string | undefined;
  let matches = 0;
  for (const [name, text] of plan.files) {
    if (Ed.hooks.remoteFiles?.isPath(name)) continue;
    const candidate = localPath(name, H.dirname(file));
    const intended = name === named || actual(candidate) === path;
    if (!intended && !sameFile(candidate, path)) continue;
    if (++matches > 1) fail(`${path}: multiple tangle names resolve to the same file`);
    // Replacing a different hard link would not publish this named entry.
    if (intended) output = text;
  }
  return output ?? fail(`${named}: target is not in the saved tangle plan`);
}
const matchingVisitors = (path: string) => E.buffers.filter(b => b.file && !b.shared && !Ed.hooks.remoteFiles?.isPath(b.file) &&
  sameEntry(actual(localPath(b.file)), path));
function checkVisitors(path: string, visitors: EdBuffer[], rev: EdWritableDiskRevision, text: string, format: EdFileFormat, output: string) {
  for (const b of visitors) {
    if (b.modified || b.fileCodingVersion !== undefined) fail(`${path}: modified target visitor ${b.name}`);
    if (b.readOnly || b.fileFormat?.binary || b.excerpt || b.excerptList || b.brainNote || b.brainBody)
      fail(`${path}: read-only or unsupported target visitor ${b.name}`);
    if (text !== output && b.textProperties?.has('read-only') && Ed.planHitsReadOnlyText(b, [[0, text, output]]))
      fail(`${path}: target visitor ${b.name} has read-only text`);
    const disk = b.disk?.revision;
    if (disk?.kind !== rev.kind || disk.kind === 'file' && (rev.kind !== 'file' ||
        disk.identity !== rev.identity || disk.content !== rev.content) || b.text !== text)
      fail(`${path}: target visitor ${b.name} does not match disk; revert it first`);
    const f = b.fileFormat;
    if (f && (f.encoding !== format.encoding || f.bom !== format.bom || f.eol !== format.eol))
      fail(`${path}: target coding changed; review again`);
  }
}
function checkTarget(a: Binding, output: string, plan: BabelTanglePlan) {
  pathStillBound(a);
  if (planned(plan, a.file, a.named, a.path) !== output) fail(`${a.path}: target mapping changed`);
  checkOwnership(a.file, a.path, a);
  if (!sameRevision(files.diskState!(a.path), a.accepted)) fail(`${a.path}: changed on disk`);
  const visitors = matchingVisitors(a.path);
  checkVisitors(a.path, visitors, a.accepted, a.original, a.format, output);
  return visitors;
}
function remove(a: Binding) {
  const set = owners.get(a.b);
  set?.delete(a);
  if (!set?.size) owners.delete(a.b);
  pending.delete(a);
}
function patch(a: Binding, old: string, proposed: string) {
  return `Source: ${S.write(a.source)}\nTarget: ${S.write(a.path)}\n\n` + Ed.aiRewriteDiff(a.path, old, proposed, 0);
}
function showConflict(a: Binding, why: unknown, output: string | undefined) {
  // Never follow a changed path just to produce the diagnostic. A dirty visitor is the version
  // the user stands to lose; otherwise show the actual current bytes when still safely readable.
  let old = a.original, title = 'Last accepted target';
  try {
    pathStillBound(a);
    const dirty = matchingVisitors(a.path).find(b => b.modified);
    if (dirty) { old = dirty.text; title = `Modified visitor ${S.write(dirty.name)}`; }
    else {
      let now = files.readWithRevision!(a.path);
      if ('binary' in now && now.binary && a.format.encoding.startsWith('utf-16'))
        now = files.readWithRevision!(a.path, a.format.encoding);
      if (!('binary' in now) || !now.binary) { old = 'text' in now ? now.text : ''; title = 'Current target'; }
    }
  } catch { /* No current bytes may be available (deleted directory, revoked access, retarget). */ }
  const whyText = why instanceof Error && !(why instanceof S.SchemeError) ? why.message : Ed.errorText(why);
  const report = Ed.getBufferCreate(S.str(L.call('generate-new-buffer-name', ['*Babel Save Conflict*'])));
  report.text = `Stopped: ${whyText}\n` + (output === undefined
    ? `No proposed output; comparing last accepted bytes with ${title.toLowerCase()}.\n\n` + patch(a, a.original, old)
    : `${title}\n\n` + patch(a, old, output));
  report.mode = 'special-mode'; report.modified = false; report.readOnly = true; report.pt = 0;
  Ed.popToBuffer(report, false);
  Ed.message(`Babel on save stopped: ${whyText} (see ${report.name})`);
}
blocking('%babel-arm-target', 'base target', 'Review and arm one checked tangle on successful local source save.', function* ([baseArg, targetArg]) {
  const b = sourceBuffer(), file = localPath(b.file!), source = actual(file);
  const base = S.str(baseArg), named = S.str(targetArg), path = targetPath(file, source, named);
  const noteRevision = b.disk?.revision;
  if (!noteRevision || !sameRevision(files.diskState!(file), noteRevision)) return fail(`${source}: visit or revert the current note first`);
  const plan = EdBabelCore.babelTanglePlan({ text: b.text, base });
  if ('error' in plan) return fail(plan.error);
  if (!plan.files.some(([name]) => name === named)) return fail(`${named}: not a tangle target of this note`);
  const output = planned(plan, file, named, path);
  checkOwnership(file, path);
  const visitors = matchingVisitors(path), vf = visitors[0]?.fileFormat;
  const disk = files.readWithRevision!(path, vf?.encoding), accepted = disk.diskRevision;
  if ('binary' in disk && disk.binary || accepted.kind === 'file' && accepted.readOnly) return fail(`${path}: binary or read-only target`);
  const original = 'text' in disk ? disk.text : '';
  const format = vf ?? ('encoding' in disk ? { encoding: disk.encoding, bom: disk.bom, eol: disk.eol, binary: false } : utf8);
  const a: Binding = { b, file, source, base, named, path, accepted, original, format };
  checkVisitors(path, visitors, accepted, original, format, output);
  const sel = E.sel, shown = sel?.buffer;
  if (!(yield* confirm(`Arm tangle on successful saves of ${S.write(source)} into ${S.write(path)}?`, b, patch(a, original, output)))) return false;
  if (sel !== E.sel || shown !== E.sel?.buffer || E.current !== b || sourceBuffer() !== b ||
      !sameRevision(files.diskState!(file), noteRevision)) return fail('source changed during review');
  try { checkTarget(a, output, plan); } catch (e) { showConflict(a, e, output); throw e; }
  let set = owners.get(b);
  if (!set) owners.set(b, set = new Set());
  set.add(a);
  return path;
});
L.D('%babel-disarm-target', 'base target', 'Disarm one local source/target pair, including queued jobs.', ([_base, arg]: SchemeValue[]) => {
  const b = sourceBuffer(), name = S.str(arg);
  for (const a of owners.get(b) ?? []) if (a.named === name || a.path === name || actual(localPath(name, H.dirname(a.file))) === a.path) {
    remove(a); return a.path;
  }
  return fail(`${name}: not armed for this note`);
});
function publish(a: Binding, input: Saved, output: string) {
  if (!sameRevision(a.b.disk?.revision, input.revision) || !sameRevision(files.diskState!(a.file), input.revision))
    fail(`${a.source}: saved revision is no longer on disk`);
  const visitors = checkTarget(a, output, input.plans.get(a.base)!);
  if (a.accepted.kind === 'file' && a.original === output) return;
  const wasMissing = a.accepted.kind === 'missing';
  const written = files.replaceCheckedEntry!(a.path, output, a.format, a.accepted);
  a.accepted = written; a.original = output;
  for (const b of visitors) {
    // Replacement detaches other hard links. Only update visitors that still name the published entry.
    if (b.modified || !b.file || actual(localPath(b.file)) !== a.path) continue;
    const receipt = files.diskState!(b.file);
    if (receipt.kind !== 'file' || receipt.identity !== written.identity || receipt.content !== written.content) continue;
    const { file, fileFormat, ver } = b;
    // A disk replacement cannot prove which of two identical old fences survived.
    Ed.releaseExcerpt(b);
    if (b.ver !== ver || b.modified || b.file !== file || b.fileFormat !== fileFormat || !E.buffers.includes(b)) continue;
    if (b.text !== output) {
      Ed.flushPendingUndo(b);
      const before = Ed.snap(b), pin = b.pin;
      b.pin = Math.min(pin, before.ver);
      try { Ed.applyLineDiff(b, output, 'disk'); Ed.recordUndo(b, before, false); } finally { b.pin = pin; }
    }
    if (b.file !== file || b.fileFormat !== fileFormat || b.text !== output || !E.buffers.includes(b)) continue;
    b.fileFormat = a.format;
    Ed.markSaved(b); Ed.noteDisk(b, receipt.stamp, receipt);
  }
  Ed.hooks.filesChanged?.([{ path: a.path, type: wasMissing ? 1 : 2 }]);
}
// One plan or commit per idle turn. Replacing a pending slot drops both obsolete input and a
// prepared proposal; targets from the same save share their parse/plan. The final gate and
// descriptor-checked commit are synchronous, so no other editor command can interleave them.
let scheduled = false;
function schedule() {
  if (scheduled || !pending.size) return;
  scheduled = true;
  Ed.host.idle(() => {
    const next = pending.entries().next();
    try {
      if (next.done) return;
      const [a, job] = next.value;
      pending.delete(a);
      try {
        if (job.output === undefined) {
          let plan = job.input.plans.get(a.base);
          if (!plan) job.input.plans.set(a.base, plan = EdBabelCore.babelTanglePlan({ text: job.input.text, base: a.base }));
          job.output = planned(plan, a.file, a.named, a.path);
          pending.set(a, job);
        } else publish(a, job.input, job.output);
      } catch (e) { remove(a); showConflict(a, e, job.output); }
    } finally { scheduled = false; schedule(); }
  });
}
Ed.hooks.localExplicitSaved = (b, file, text, revision) => {
  const set = owners.get(b);
  if (!set) return;
  const input: Saved = { text, revision, plans: new Map() };
  for (const a of set) if (a.file === localPath(file)) pending.set(a, { input });
  schedule();
};
const killed = Ed.hooks.bufferKilled, wrote = Ed.hooks.wrote;
Ed.hooks.bufferKilled = b => { for (const a of owners.get(b) ?? []) remove(a); killed?.(b); };
Ed.hooks.wrote = (b, name) => {
  for (const a of owners.get(b) ?? []) if (!b.file || Ed.hooks.remoteFiles?.isPath(b.file) || files.resolve(b.file) !== a.file) remove(a);
  wrote?.(b, name);
};
})();
