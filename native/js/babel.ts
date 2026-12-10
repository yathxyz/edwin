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
/* Only the initiating frame's interactive save can queue this one reviewed output.
   The receipt is rendered from immutable saved text; the checked host replaces one leaf. */
if (!files.readMaterialization || !files.materializationEntry || !files.diskState || !files.replaceCheckedEntry) return;
interface Header { from: number; to: number; bodyEnd: number; plainBody: boolean; text: string }
interface Binding {
  b: EdBuffer; frame: EdFrame | null; armed: boolean;
  file: string; source: string; sourceKey: string; base: string; named: string; path: string; targetKey: string;
  headers: Header[]; accepted: EdWritableDiskRevision; original: string; format: EdFileFormat;
}
interface Job { text: string; index?: BabelTangleIndex; output?: string }
const owners = new Map<EdBuffer, Binding>(), pending = new Map<Binding, Job>();
const fail = (why: string): never => signal('file-error', `Babel on save: ${why}`);
const leaf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const entryKey = (parent: string, p: string) => parent + '/' + EdBabelCore.missingTangleKey(leaf(p));
const safeBufferPath = (b: EdBuffer) => b.file && !b.shared && !Ed.hooks.remoteFiles?.isPath(b.file) &&
  !b.file.startsWith('//') && !b.file.includes('\\');
function validNames(index: BabelTangleIndex, named: string) {
  if (!index.names.includes(named)) fail(`${named}: not a literal tangle target of this note`);
  for (const n of index.names) if (!EdBabelCore.literalTanglePath(n) ||
      /^[a-z]:\//i.test(n) && !files.tree?.windows || /(?:^|\/)\.{1,2}$/.test(n))
    fail(`unsafe tangle target ${S.write(n)}; use a literal local file name`);
}
// Only already visited names may be inspected for visitor aliases. An unchecked tangle
// operand, including its parent, NEVER goes through truename: the host walks it no-follow.
function visitorEntry(p: string) { return H.join(files.truename(H.dirname(p)), leaf(p)); }
function sameRevision(a: EdDiskRevision | undefined, b: EdWritableDiskRevision) {
  return a?.kind === b.kind && a.parent === b.parent && (a.kind === 'missing' || b.kind === 'file' &&
    a.location === b.location && a.identity === b.identity && a.stamp === b.stamp && a.content === b.content && a.permissions === b.permissions);
}
const noteMode = (b: EdBuffer) => /\.org$/i.test(b.file ?? '') || Ed.modeChain(b.mode).includes('markdown-mode');
function sourceBuffer() {
  noReplay();
  const b = localBuffer();
  if (!b.file || b.excerpt || b.excerptList || Ed.listLanguageDisplay(b) || b.saveLocalBuffer ||
      !E.buffers.includes(b) || !safeBufferPath(b) || !noteMode(b))
    fail('visit the actual local Markdown or Org note');
  return b;
}
function pathStillBound(a: Binding) {
  if (Ed.host.files !== files || !safeBufferPath(a.b) || files.resolve(a.b.file!) !== a.file || !E.buffers.includes(a.b) ||
      !noteMode(a.b) || a.frame && !E.frames.includes(a.frame) || files.truename(a.file) !== a.source)
    fail(`${a.path}: source or frame changed`);
}
function sameEntry(key: string, r: EdWritableDiskRevision | undefined, other: string, s: EdWritableDiskRevision | undefined) {
  return key === other || r?.kind === 'file' && s?.kind === 'file' && r.identity === s.identity;
}
function checkOwnership(a: Binding) {
  const seen = new Set<Binding>(), walk = [a];
  for (const e of owners.values()) if (e !== a) {
    if (sameEntry(e.sourceKey, e.b.disk?.revision, a.sourceKey, a.b.disk?.revision)) fail(`${a.source}: already armed`);
    if (sameEntry(e.targetKey, e.accepted, a.targetKey, a.accepted)) fail(`${a.path}: already owned by ${e.source}`);
  }
  while (walk.length) {
    const e = walk.pop()!;
    if (sameEntry(e.targetKey, e.accepted, a.sourceKey, a.b.disk?.revision))
      fail(`${a.path}: a note cannot tangle onto itself or form a cycle`);
    for (const n of owners.values()) if (n !== a && !seen.has(n) && sameEntry(e.targetKey, e.accepted, n.sourceKey, n.b.disk?.revision)) {
      seen.add(n); walk.push(n);
    }
  }
}
function distinct(index: BabelTangleIndex, a: Binding) {
  const dir = H.dirname(a.path);
  for (const name of index.names) {
    if (name === a.named) continue;
    const p = files.resolve(H.join(H.dirname(a.file), name));
    // A header naming a different directory is not authority to probe it. Use only a
    // separately visited path or a sibling of the explicitly selected destination.
    if (H.dirname(p) !== dir && !E.buffers.some(b => safeBufferPath(b) && b.file === p))
      fail(`${name}: cannot rule out a target alias; visit that output or move its header`);
    const entry = files.materializationEntry!(p);
    if (entryKey(entry.parentIdentity, p) === a.targetKey) fail(`${name}: ambiguous duplicate target name`);
    if (entry.kind === 'other') fail(`${name}: possible linked alias; move its header`);
  }
}
function matchingVisitors(path: string, targetKey: string, revision: EdWritableDiskRevision) {
  return E.buffers.filter(b => {
    if (!safeBufferPath(b)) return false;
    const p = files.resolve(b.file!), disk = b.disk?.revision;
    if (p === path || disk && (disk.parent === revision.parent ||
        disk.kind === 'file' && revision.kind === 'file' && disk.identity === revision.identity)) return true;
    return EdBabelCore.missingTangleKey(leaf(p)) === EdBabelCore.missingTangleKey(leaf(path)) &&
      entryKey(files.materializationEntry!(visitorEntry(p)).parentIdentity, p) === targetKey;
  });
}
function checkVisitors(path: string, visitors: EdBuffer[], rev: EdWritableDiskRevision, text: string, format: EdFileFormat, output: string) {
  for (const b of visitors) {
    if (b.modified || b.fileCodingVersion !== undefined) fail(`${path}: modified target visitor ${b.name}`);
    // A different leaf may refer to this object (e.g. a visitor through a symlink).
    // Replacing an entry is not authority to rebind a visitor of an uncertain alias.
    if (files.resolve(b.file!) !== path) fail(`${path}: ambiguous target visitor ${b.name}`);
    if (b.readOnly || b.fileFormat?.binary || b.excerpt || b.excerptList || b.brainNote || b.brainBody)
      fail(`${path}: read-only or unsupported target visitor ${b.name}`);
    if (text !== output && b.textProperties?.has('read-only') && Ed.planHitsReadOnlyText(b, [[0, text, output]]))
      fail(`${path}: target visitor ${b.name} has read-only text`);
    if (!sameRevision(b.disk?.revision, rev) || b.text !== text)
      fail(`${path}: target visitor ${b.name} does not match disk; revert it first`);
    const f = b.fileFormat;
    if (f && (f.encoding !== format.encoding || f.bom !== format.bom || f.eol !== format.eol))
      fail(`${path}: target coding changed; review again`);
  }
}
function checkTarget(a: Binding, output: string, index: BabelTangleIndex) {
  pathStillBound(a);
  distinct(index, a); checkOwnership(a);
  const revision = files.readMaterialization!(a.path, a.format.encoding).diskRevision;
  if (!sameRevision(revision, a.accepted)) fail(`${a.path}: changed on disk`);
  const visitors = matchingVisitors(a.path, a.targetKey, revision);
  checkVisitors(a.path, visitors, a.accepted, a.original, a.format, output);
  return visitors;
}
function remove(a: Binding) {
  if (owners.get(a.b) === a) owners.delete(a.b);
  pending.delete(a);
}
function retire(a: Binding, why: string) {
  remove(a); Ed.message(`Babel on save disarmed: ${a.path}: ${why}`);
}
function patch(a: Binding, old: string, proposed: string) {
  const mode = a.accepted.kind === 'missing' ? '0644 (subject to umask)' :
    ((a.accepted.mode ?? fail('cannot review target permissions')) & 0o7777).toString(8).padStart(4, '0');
  return `Source: ${S.write(a.source)}\nTarget: ${S.write(a.path)}\nMode: ${mode}\nReviewed headers:\n` +
    a.headers.map(h => h.text).join('') + '\n' + Ed.aiRewriteDiff(a.path, old, proposed, 0);
}
function showConflict(a: Binding, why: unknown, output: string | undefined) {
  // Reporting refusal conveys no new read authority. In particular never follow a path
  // that changed after a check to fill this diff with an unreviewed referent's text.
  const whyText = errorMessage(why);
  const report = Ed.getBufferCreate(S.str(L.call('generate-new-buffer-name', ['*Babel Save Conflict*'])));
  report.text = `Stopped: ${whyText}\nLast accepted target\n\n` +
    (output === undefined ? `No proposed output.\nSource: ${S.write(a.source)}\nTarget: ${S.write(a.path)}\n` : patch(a, a.original, output));
  report.mode = 'special-mode'; report.modified = false; report.readOnly = true; report.pt = 0;
  Ed.popToBuffer(report, false);
  Ed.message(`Babel on save stopped: ${whyText} (see ${report.name})`);
}
function errorMessage(e: unknown) {
  return e instanceof Error && !(e instanceof S.SchemeError) ? e.message : Ed.errorText(e);
}
function checkedHeaders(a: Binding, index: BabelTangleIndex, text: string, positions: boolean) {
  const blocks = index.blocks(a.named);
  if (blocks.length !== a.headers.length) return false;
  return blocks.every((b, i) => {
    const h = a.headers[i];
    if (positions) { h.bodyEnd = b.bodyEnd; h.plainBody = b.fence?.prefix === ''; }
    return (!positions || h.from === b.headerStart) && h.text.length === b.bodyStart - b.headerStart &&
      text.startsWith(h.text, b.headerStart);
  });
}
blocking('%babel-arm-target', 'base target', 'Review and arm one checked tangle on successful local source save.', function* ([baseArg, targetArg]) {
  const b = sourceBuffer(), frame = E.frame, file = files.resolve(b.file!);
  if (owners.has(b)) return fail(`${file}: already armed or under review; disarm it first`);
  const base = S.str(baseArg), named = S.str(targetArg), index = EdBabelCore.tangleSourceIndex(b, base);
  validNames(index, named); // ALL raw names before ANY target lookup.
  if (files.tree?.windows) return fail('cannot verify Unix target permissions on this host');
  const path = files.resolve(H.join(H.dirname(file), named)), source = files.truename(file);
  const noteRevision = b.disk?.revision;
  if (!noteRevision || !sameRevision(files.diskState!(file), noteRevision)) return fail(`${source}: visit or revert the current note first`);
  const output = index.project(named)?.text ?? fail(`${named}: not a tangle target of this note`);
  // Only an exact-path visitor can supply a coding override. An uncertain alias is
  // later rejected, not a basis for interpreting the reviewed bytes.
  const vf = E.buffers.find(b => safeBufferPath(b) && b.file === path)?.fileFormat;
  let disk: EdLocalDiskRead | EdLocalMissingFileSnapshot, targetKey: string;
  try {
    const entry = files.materializationEntry!(path);
    disk = files.readMaterialization!(path, vf?.encoding);
    if (entry.parent !== disk.diskRevision.parent) fail('target parent changed during review');
    targetKey = entryKey(entry.parentIdentity, path);
  }
  catch (e) { return fail(`${path}: ${errorMessage(e)}; use the real directory and an unlinked regular file or a missing leaf`); }
  const accepted = disk.diskRevision;
  if ('binary' in disk && disk.binary || accepted.kind === 'file' && accepted.readOnly) return fail(`${path}: binary or read-only target`);
  const original = 'text' in disk ? disk.text : '';
  const format: EdFileFormat = vf ?? ('encoding' in disk ? { encoding: disk.encoding, bom: disk.bom, eol: disk.eol, binary: false } :
    { encoding: 'utf-8', bom: false, eol: 'lf', binary: false });
  const headers = index.blocks(named).map(block => ({
    from: block.headerStart, to: block.bodyStart, bodyEnd: block.bodyEnd,
    plainBody: block.fence?.prefix === '', text: b.text.slice(block.headerStart, block.bodyStart),
  }));
  const sourceKey = entryKey(files.materializationEntry!(source).parentIdentity, source);
  const a: Binding = { b, frame, armed: false, file, source, sourceKey, base, named, path, targetKey, headers, accepted, original, format };
  distinct(index, a); checkOwnership(a);
  checkVisitors(path, matchingVisitors(path, targetKey, accepted), accepted, original, format, output);
  const sel = E.sel, shown = sel?.buffer;
  owners.set(b, a); // Invalidate a pending consent prompt just like an armed binding.
  try {
    if (!(yield* confirm(`Arm tangle on successful saves of ${S.write(source)} into ${S.write(path)}?`, b, patch(a, original, output)))) return false;
    if (owners.get(b) !== a || frame !== E.frame || sel !== E.sel || shown !== E.sel?.buffer || E.current !== b || sourceBuffer() !== b ||
        !sameRevision(files.diskState!(file), noteRevision)) return fail('source changed during review');
    try { checkTarget(a, output, index); } catch (e) { showConflict(a, e, output); throw e; }
    a.armed = true;
    return path;
  } finally { if (!a.armed) remove(a); }
});
L.D('%babel-disarm-target', 'base target', 'Disarm one local source/target pair, including queued jobs.', ([_base, arg]: SchemeValue[]) => {
  const b = sourceBuffer(), name = S.str(arg), a = owners.get(b);
  if (a && a.frame === E.frame && a.named === name) { remove(a); return a.path; }
  return fail(`${name}: not armed for this note`);
});
function publish(a: Binding, job: Job, output: string) {
  // A later ordinary save can advance disk without authorizing or invalidating this
  // immutable job. An unaccepted external change is still a conflict.
  const current = a.b.disk?.revision;
  if (!current || !sameRevision(files.diskState!(a.file), current)) fail(`${a.source}: source changed on disk`);
  const visitors = checkTarget(a, output, job.index!);
  if (a.accepted.kind === 'file' && a.original === output) return;
  const wasMissing = a.accepted.kind === 'missing';
  let published = false;
  try {
    const written = files.replaceCheckedEntry!(a.path, output, a.format, a.accepted);
    published = true;
    a.accepted = written; a.original = output;
    for (const b of visitors) {
      const { file, ver, fileFormat } = b;
      Ed.releaseExcerpt(b);
      if (b.file !== file || b.ver !== ver || b.modified || b.fileFormat !== fileFormat || !E.buffers.includes(b))
        fail(`visitor ${b.name} changed during reconciliation`);
      if (b.text !== output) {
        Ed.flushPendingUndo(b);
        const before = Ed.snap(b), pin = b.pin;
        b.pin = Math.min(pin, before.ver);
        try { Ed.applyLineDiff(b, output, 'disk'); Ed.recordUndo(b, before, false); } finally { b.pin = pin; }
      }
      if (b.file !== file || b.fileFormat !== fileFormat || b.text !== output || !E.buffers.includes(b)) fail(`visitor ${b.name} changed`);
      b.fileFormat = a.format;
      Ed.markSaved(b); Ed.noteDisk(b, written.stamp, written);
    }
    Ed.hooks.filesChanged?.([{ path: a.path, type: wasMissing ? 1 : 2 }]);
  } catch (e) {
    if (!published && !(typeof e === 'object' && e !== null && 'published' in e && e.published === true)) throw e;
    // The disk commit is irrevocable. Keep any unadopted visitor's old baseline so its
    // next save requires reconciliation rather than silently accepting the new bytes.
    remove(a);
    Ed.message(`Babel on save wrote ${a.path}; output published, but reconciliation failed: ${errorMessage(e)}. Revert the target visitor and review again.`);
  }
}
// Plan and commit on separate idle turns; only a newer eligible frame save supersedes its slot.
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
          const index = job.index = a.b.rope.flat === job.text ? EdBabelCore.tangleSourceIndex(a.b, a.base) :
            EdBabelCore.tangleIndex(job.text, a.base, a.file);
          validNames(index, a.named);
          if (!checkedHeaders(a, index, job.text, false)) fail(`${a.named}: reviewed headers changed`);
          job.output = index.project(a.named)?.text ?? fail(`${a.named}: not in the saved plan`);
          pending.set(a, job);
        } else publish(a, job, job.output);
      } catch (e) { remove(a); showConflict(a, e, job.output); }
    } finally { scheduled = false; schedule(); }
  });
}
Ed.hooks.localExplicitSaved = (b, file, text, _revision, frame) => {
  const a = owners.get(b);
  if (a?.armed && a.frame === frame && file === a.file) { pending.set(a, { text }); schedule(); }
};
const killed = Ed.hooks.bufferKilled, invalidated = Ed.hooks.sourceInvalidated, edited = Ed.hooks.edited, wrote = Ed.hooks.wrote;
Ed.hooks.bufferKilled = b => { const a = owners.get(b); if (a) retire(a, 'source killed'); killed?.(b); };
Ed.hooks.sourceInvalidated = (b, why) => { const a = owners.get(b); if (a) retire(a, why); invalidated?.(b, why); };
Ed.hooks.wrote = (b, name) => {
  const a = owners.get(b);
  if (a && b.file !== a.file) retire(a, 'source saved under another name');
  wrote?.(b, name);
};
Ed.onFrameEvent(ev => {
  if (ev.type === 'blur' && ev.frame && !E.frames.includes(ev.frame))
    for (const a of owners.values()) if (a.frame === ev.frame) retire(a, 'arming frame closed');
});
Ed.hooks.edited = (b, entry, batch) => {
  const a = owners.get(b);
  if (a) {
    // Even an undo or a batch that restores identical header bytes must not revive
    // an opener that was removed. Advance only headers untouched by each splice.
    let plainBodyEdit = false;
    const shift = (pos: number, del: string, ins: string) => {
      for (const h of a.headers) {
        if (pos < h.bodyEnd) {
          if (h.plainBody && pos >= h.to && pos + del.length <= h.bodyEnd &&
              (!batch || batch.ops.length === 1) && !/[\r\n]/.test(del) && !/[\r\n]/.test(ins)) {
            // Inside an unprefixed closed body only a delimiter row can expose a new
            // header. Ordinary typing moves byte ranges without rebuilding the index.
            let i = Ed.bol(b.rope, pos), c = b.rope.charCodeAt(i);
            while (c === 32 || c === 9) c = b.rope.charCodeAt(++i);
            plainBodyEdit = c !== 35 && c !== 96 && c !== 126;
          }
          h.bodyEnd += ins.length - del.length;
        }
        if (pos >= h.to) continue;
        if (pos + del.length > h.from || pos === h.from && ins && !ins.endsWith('\n')) return false;
        h.from += ins.length - del.length; h.to += ins.length - del.length;
      }
      return true;
    };
    try {
      const intact = batch ? batch.ops.every(([p, d, i]) => shift(p, d, i)) : entry && shift(entry.pos, entry.del, entry.ins);
      if (!intact || !plainBodyEdit && !checkedHeaders(a, EdBabelCore.tangleSourceIndex(b, a.base, batch?.ops), b.text, true))
        retire(a, 'source or reviewed header changed');
    } catch { retire(a, 'cannot establish the reviewed header'); }
  }
  edited?.(b, entry, batch);
};
})();
