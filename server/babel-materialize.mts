// Session-only, frame-approved Babel outputs. The publisher never edits a target buffer in
// anticipation of a disk write. Its only trigger is an explicit save receipt from Buffers.
import fs from 'node:fs';
import path from 'node:path';
import { checkedSaves, checkSaveRevision, diskState, foldMaterializationName as fold, MaterializationCommittedError, readMaterialization, sameFormat,
  saveMaterialization, savedObjectKey, sameVisitedEntry, visitCouldAlias, type DiskFormat, type SaveRevision } from './files.mts';
import { canonicalFilePath, under } from './paths.mts';
import { randomId } from './journal.mts';
import { checkProtected } from './agent-files.mts';
import type { SBuf, SourceGrant } from './buffers.mts';
import type { Op } from './proto.mts';
import type { Server, SchemeValue } from './main.mts';
import type { EditorFrame } from './session.mts';

interface Selection {
  source: SBuf; file: string; grant: SourceGrant; frame: EditorFrame; base: string; name: string;
  literal: string; real: string; parents: string; target: SBuf; targetGrant: SourceGrant;
}
interface Snapshot { ver: number; text: string }
type Header = { start: number; end: number; text: string };
interface Arm extends Selection {
  readonly nonce: string;
  disk: DiskFormat; sourceDisk: DiskFormat; targetVer: number; accepted: string; headers: Header[];
  latest?: Snapshot; retire?: () => void;
}
const sameRevision = (a?: SaveRevision, b?: SaveRevision) => !!a && !!b && a.parent === b.parent && a.entry === b.entry && a.content === b.content;
// Interpret the header as a local filename, never as a host operand or a pattern.
function spelling(file: string, name: string): string | undefined {
  if (!globalThis.EdBabelCore.literalTanglePath(name) || /^\/?[a-z][\w+.-]*:/i.test(name)) return;
  const resolved = path.resolve(path.dirname(file), name);
  if (/^\/(?:dev|proc|sys)(?:\/|$)/.test(resolved)) return;
  return resolved;
}
// Bind every literal parent component, including pre-existing symlinks. The checked
// I/O layer independently pins the canonical directory and never follows a leaf link.
function parentStamp(file: string, expected?: string): string {
  let prefix = '', stamp = '';
  for (const component of path.dirname(file).split('/')) if (component) {
    prefix += '/' + component;
    const st = fs.lstatSync(prefix, { bigint: true });
    stamp += `${st.dev}:${st.ino}:${st.isSymbolicLink() ? st.ctimeNs : ''}/`;
    if (expected !== undefined && !expected.startsWith(stamp)) throw new Error('The reviewed parent path changed');
  }
  return stamp;
}
const reviewLimit = 1024 * 1024;

export function installMaterialization(srv: Server, serialize: (real: string, write: () => Promise<void>) => Promise<void>) {
  if (!checkedSaves) return;
  const { buffers: B, auth, Ed, L } = srv, S = L.S;
  const owners = new Map<SBuf, Arm>(), sources = new Map<SBuf['ed'], Arm>();
  const fail = (message: string): never => { throw new S.SchemeError('user-error', message, []); };
  function sourceContext(base: string, name: string) {
    const thread = srv.threads.current, frame = thread?.frame;
    if (!thread || !frame || frame.closed || frame.client !== thread.client) return fail('Arming/disarming needs a live calling frame');
    const source = B.ofEd(Ed.E.current);
    if (!source?.file || source.special || source.scopedWriter || source.ed.excerpt || source.ed.excerptList || source.id !== thread.requestBuffer)
      return fail('Select the actual visited source note first');
    if (path.parse(source.file).name !== base) return fail('The tangle base no longer names this note');
    const grant = B.sourceGrant(frame.client, source);
    return { source, file: source.file, grant, frame, base, name };
  }
  function selection(c: ReturnType<typeof sourceContext>): Selection {
    const literal = spelling(c.file, c.name);
    if (!literal) return fail('Tangle target must be a literal local file path');
    let target = B.byFile(literal);
    if (!target) for (const sb of c.frame.client.buffers) {
      if (sb.grants.get(c.frame.client)?.visitedAliases?.has(literal)) { target = sb; break; }
    }
    if (!target?.file) return fail('Visit the exact tangle target before arming it');
    const targetGrant = B.sourceGrant(c.frame.client, target);
    return { ...c, literal, real: target.file, target, targetGrant, parents: parentStamp(literal) };
  }
  function authority(a: Selection) {
    B.checkGrant(a.target, a.targetGrant);
    if (a.frame.closed || a.source.file !== a.file || a.source.ed.file !== a.file || a.target.file !== a.real || a.target.ed.file !== a.real)
      fail('The approving frame or visited file changed');
    const src = fs.lstatSync(a.file, { bigint: true, throwIfNoEntry: false });
    if (src && (!src.isFile() || src.nlink !== 1n)) fail('Ambiguous source: a link or non-regular file');
    B.checkSourceWrite(a.source, a.grant, undefined, 'file');
    if (a.source.scopedWriter || a.target.scopedWriter || auth.inState(a.file) || auth.inState(a.real))
      fail('Cannot materialize a scoped file or daemon state');
    if (a.source === a.target) fail('A note cannot tangle onto itself (source alias)');
    if (parentStamp(a.literal, a.parents) !== a.parents ||
        path.join(canonicalFilePath(path.dirname(a.literal)), path.basename(a.literal)) !== a.real)
      fail('The reviewed target path changed or is a link');
    const leaf = fs.lstatSync(a.real, { bigint: true, throwIfNoEntry: false });
    if (leaf && (!leaf.isFile() || leaf.nlink !== 1n)) fail('Ambiguous target: a link, hard-linked or non-regular file');
    auth.checkRead(a.real); B.checkSourceWrite(a.target, a.targetGrant, undefined, 'file');
  }
  function checkClaim(a: Selection) {
    const source = sources.get(a.source.ed), owner = owners.get(a.target);
    if (source && source !== a) fail(`${a.file} already armed a target`);
    if (owner && owner !== a) fail(`${a.real} is already armed by ${owner.file}`);
    for (let b = a.source;;) {
      if (b === a.target) fail('Tangle outputs cannot form a cycle');
      const incoming = owners.get(b);
      if (!incoming) break;
      b = incoming.source;
    }
  }
  function index(a: Selection, text: string) {
    return globalThis.EdBabelCore.tangleIndex(text, a.base, a.file);
  }
  function headers(a: Selection, idx: BabelTangleIndex): Header[] {
    return idx.blocks(a.name).map(b => ({ start: b.headerStart, end: b.bodyStart, text: a.source.ed.rope.slice(b.headerStart, b.bodyStart) }));
  }
  function project(a: Selection, idx: ReturnType<typeof index>): string {
    return idx.project(a.name, { outputUnits: reviewLimit })?.text ?? fail(`${a.name} is no longer a tangle target of ${a.file}`);
  }
  function distinct(a: Selection, names: readonly string[], missing: boolean) {
    const dir = path.dirname(a.real), literalDir = path.dirname(a.literal);
    // Both names can be absent, leaving no inode to compare. Refuse ambiguous folds
    // conservatively rather than creating a probe in the reviewed directory.
    const folded = fold(a.real), literalFolded = missing ? fold(a.literal) : '';
    const alias = (p: string) => {
      for (let links = 0;; links++) {
        if (p === a.literal || p === a.real || a.targetGrant.visitedAliases?.has(p)) return true;
        if (missing) { const key = fold(p); if (key === folded || key === literalFolded) return true; }
        // Inspect only sibling entries. Resolve links by reading their literal names,
        // not opening referents or following a chain into an unreviewed directory.
        const parent = path.dirname(p);
        if (parent !== dir && parent !== literalDir) {
          if (links) fail('Ambiguous alias: a sibling link leaves the reviewed directory');
          return false;
        }
        const leaf = path.join(dir, path.basename(p)), st = fs.lstatSync(leaf, { bigint: true, throwIfNoEntry: false });
        if (!st) return false;
        if (st.isSymbolicLink()) {
          if (links === 40) fail('Ambiguous tangle link chain');
          p = path.resolve(dir, fs.readlinkSync(leaf));
        } else {
          if (missing || fold(leaf) !== folded) return false;
          const target = fs.lstatSync(a.real, { bigint: true, throwIfNoEntry: false });
          return !!target && st.dev === target.dev && st.ino === target.ino;
        }
      }
    };
    for (const name of names) if (name !== a.name) {
      const other = spelling(a.file, name);
      if (!other) fail(`Tangle target must be a literal local file path: ${name}`);
      if (alias(other!)) fail(`Multiple tangle names resolve to ${a.real}`);
    }
    const revision = a.target.fileState?.disk.revision, base = path.basename(a.real);
    for (const sb of B.byJid.values()) {
      if (sb === a.target || !sb.file) continue;
      const other = sb.fileState?.disk.revision;
      if (alias(sb.file) || (revision && other && sameVisitedEntry(revision, other, base, path.basename(sb.file))))
        fail(`Ambiguous target visitor for ${a.real}`);
      // Another already-visited canonical name can become a link after its last
      // receipt. Never follow it merely to find out which dirty buffer it aliases.
      if (sb !== a.source && (owners.has(sb) || sb.hold || sb.diskChanged ||
          ((sb.ver !== sb.savedVer || sb.fileState?.writeCoding) && sb.modified))) {
        try { if (!visitCouldAlias(sb.file)) continue; } catch { /* an unverified parent cannot exclude aliasing */ }
        fail(`Ambiguous dirty or armed visitor for ${a.real}`);
      }
    }
  }
  function visitor(a: Selection, disk: DiskFormat, text: string, ver: number) {
    const t = a.target;
    if (t.modified || t.diskChanged || t.hold || t.history.entries.get(t.ver)?.pending)
      fail(`${a.real}: dirty or unsettled target visitor; its edits were kept`);
    if (t.ver !== ver || !sameRevision(disk.revision, t.fileState?.disk.revision) || !sameFormat(disk.format, t.ed.fileFormat))
      fail(`${a.real}: target visitor has a different accepted version, disk revision or coding`);
    B.checkSourceWrite(t, a.targetGrant, t.savedText === text ? undefined : [[0, t.savedText, text]], 'file');
  }
  function baseline(a: Selection) {
    authority(a);
    const current = readMaterialization(a.real, { known: a.target.fileState?.disk, limit: reviewLimit,
      check: auth.agent && (fd => checkProtected(auth.agent!.exclusions, a.real, fd)) });
    if (current.disk.format.binary) fail(`${a.real}: binary tangle target`);
    return current;
  }
  function unarm(a: Arm) {
    owners.delete(a.target); sources.delete(a.source.ed); delete a.source.publication;
    a.retire?.(); delete a.latest;
  }
  function notice(a: Arm, text: string, patch?: string) {
    srv.log.info('tangle', { buf: a.source.id, result: text });
    if (!a.frame.client.closed) a.frame.client.send({ t: 'msg', frame: a.frame.closed ? undefined : a.frame.id, level: 'error', text,
      ...(patch !== undefined && { tangleDiff: patch }) });
  }
  function revoke(a: Arm, reason: string) {
    unarm(a); notice(a, `Tangle disarmed: ${reason}`);
  }
  const diff = (a: Selection, old: string, proposed: string): string => Ed.aiRewriteDiff(a.real, old, proposed, 0);
  function conflict(a: Arm, reason: string, proposed: string) {
    unarm(a);
    try { authority(a); } catch { notice(a, `Tangle disarmed: ${reason}`); return; }
    let old = a.accepted;
    if (a.target.modified) old = a.target.text;
    else try { old = baseline(a).text; } catch { /* use the reviewed text, not an unverified referent */ }
    let patch = diff(a, old.slice(0, reviewLimit), proposed.slice(0, reviewLimit));
    if (patch.length > reviewLimit || old.length > reviewLimit || proposed.length > reviewLimit)
      patch = patch.slice(0, reviewLimit) + '\n[diff truncated]';
    notice(a, `Disarmed ${a.file} → ${a.real}: ${reason}`, patch);
  }
  const arm = L.D('%babel-arm-target', 'base target', 'Review and arm this source/target for this frame until disarmed or disconnected.', () => fail('Cannot ask for tangle approval here'));
  arm.where = 'server';
  arm.gen = function* ([base, name]: SchemeValue[]) {
    const c = sourceContext(S.str(base, '%babel-arm-target'), S.str(name, '%babel-arm-target'));
    const a = selection(c), sourceEpoch = a.source.visitEpoch, targetEpoch = a.target.visitEpoch;
    const version = a.source.ed.ver, disk = a.source.fileState!.disk, targetVer = a.target.ver;
    const idx = globalThis.EdBabelCore.tangleSourceIndex(a.source.ed, a.base);
    const reviewed = headers(a, idx), text = project(a, idx), before = baseline(a);
    function validate() {
      if (a.source.ed.ver !== version || Ed.E.current !== a.source.ed || a.source.visitEpoch !== sourceEpoch || a.target.visitEpoch !== targetEpoch ||
          a.source.hold?.ops.length || a.source.history.entries.get(a.source.ver)?.pending)
        fail('The source changed or a reviewed file was reloaded during tangle review');
      authority(a); checkClaim(a); distinct(a, idx.names, before.mode === null);
      checkSaveRevision(a.file, disk.revision);
      visitor(a, before.disk, text, targetVer); checkSaveRevision(a.real, before.disk.revision, true);
    }
    validate();
    if (before.text.length + text.length > reviewLimit) fail('Tangle exceeds the review size limit');
    const mode = before.mode === null ? '0644 (new, subject to umask)' : before.mode.toString(8).padStart(4, '0');
    const preview = `Source: ${JSON.stringify(a.file)}\nTarget: ${JSON.stringify(a.real)}\nMode: ${mode}\n${reviewed.map(h => h.text).join('')}${diff(a, before.text, text)}`;
    if (Buffer.byteLength(preview) > reviewLimit) fail('Tangle exceeds the review size limit');
    let moved = false, answer: SchemeValue;
    const stop = B.on('renamed', (from, to) => { if (under(a.literal, from) || under(a.literal, to)) moved = true; });
    try { answer = yield* srv.threads.askG(srv.threads.current, 'babel-tangle', 'Arm output on explicit source save? Type yes to arm: ', undefined, undefined, preview); }
    finally { stop(); }
    if (answer?.review !== true || answer.approved !== true) return false;
    if (moved) fail('The reviewed target path moved during review');
    validate(); // No await from this revalidation through claiming the canonical destination.
    const binding: Arm = { ...a, nonce: randomId(), disk: before.disk, accepted: before.text, headers: reviewed, targetVer, sourceDisk: disk };
    owners.set(a.target, binding); sources.set(a.source.ed, binding); a.source.publication = binding;
    binding.retire = a.frame.onClose(() => revoke(binding, 'The approving frame closed'));
    return a.real;
  };
  const disarm = L.D('%babel-disarm-target', 'base target', 'Withdraw the owning frame’s tangle-on-save approval.', ([base, name]: SchemeValue[]) => {
    const a = sourceContext(S.str(base, '%babel-disarm-target'), S.str(name, '%babel-disarm-target'));
    const b = sources.get(a.source.ed);
    if (!b || b.frame !== a.frame || b.name !== a.name) return fail('This frame has no matching armed tangle target');
    unarm(b); return b.real;
  });
  disarm.where = 'server';

  async function drain(a: Arm) {
    while (a.latest) {
      const snapshot = a.latest;
      let proposed = a.accepted;
      try {
        await serialize(a.real, () => a.target.runFileOp(async () => {
          if (a.latest !== snapshot) return;
          const idx = index(a, snapshot.text), blocks = idx.blocks(a.name);
          if (blocks.length !== a.headers.length || blocks.some((b, i) => snapshot.text.slice(b.headerStart, b.bodyStart) !== a.headers[i].text))
            fail('The saved target header differs from the review');
          const text = project(a, idx); proposed = text;
          const check = () => {
            authority(a); checkClaim(a); distinct(a, idx.names, a.disk.revision?.entry === null);
            visitor(a, a.disk, text, a.targetVer);
            checkSaveRevision(a.file, a.sourceDisk.revision);
          };
          check();
          if (a.disk.revision?.entry && a.accepted === text) { checkSaveRevision(a.real, a.disk.revision, true); return; }
          const saved = saveMaterialization(a.real, text, a.disk.format, a.disk, check);
          a.disk = { format: a.disk.format, coding: a.disk.coding, trailing: saved.trailing, identity: diskState(saved.stat),
            revision: saved.revision, fileIdentity: savedObjectKey(saved) };
          a.accepted = text;
          try {
            const adopted = B.adoptMaterialized(a.target, { text, bytes: saved.bytes, disk: a.disk }, saved.hash);
            a.targetVer = a.target.ver; await adopted;
          } catch (e) {
            if (owners.get(a.target) === a) unarm(a);
            notice(a, `Published ${a.real} but could not adopt it in the visitor; revert to reconcile. Tangle disarmed: ${e.message}`);
          }
        }));
      } catch (e) {
        if (e instanceof MaterializationCommittedError) {
          a.target.materializationNeedsRevert = true; a.target.setDiskChanged('conflict');
          if (owners.get(a.target) === a) unarm(a);
          notice(a, `Published ${a.real}; confirmation failed. Revert to reconcile. Tangle disarmed: ${e.message}`);
        } else if (owners.get(a.target) === a) conflict(a, `source revision ${snapshot.ver}: ${e.message}`, proposed);
        return;
      }
      if (a.latest === snapshot) delete a.latest;
    }
  }
  B.on('explicitSave', (source, file, ver, text, grant, frame) => {
    const a = sources.get(source.ed);
    if (!a || a.file !== file || a.grant !== grant || a.frame !== frame) return;
    const queued = !!a.latest; a.latest = { ver, text };
    if (!queued) setImmediate(() => void drain(a));
  });
  B.on('closed', (sb, client) => {
    for (const a of [sources.get(sb.ed), owners.get(sb)]) if (a && a.frame.client === client) revoke(a, 'A reviewed visit closed');
  });
  B.on('renamed', (from, to) => {
    for (const a of owners.values()) if (under(a.literal, from) || under(a.literal, to)) revoke(a, 'A reviewed path moved');
  });
  B.on('visitReset', (sb, reason, materialized) => {
    const source = sources.get(sb.ed), target = owners.get(sb);
    if (source) revoke(source, reason);
    if (target && !materialized) revoke(target, reason);
  });
  // Observe individual Scheme changes as well as atomic sequencer batches, before
  // another edit or undo can restore a header. Moving an unchanged header is fine.
  const edited = Ed.hooks.edited;
  Ed.hooks.edited = (b: SBuf['ed'], entry: { pos: number; del: string; ins: string } | null, batch?: { ops: readonly Op[]; ver: number }) => {
    const a = sources.get(b);
    if (a) {
      const ops = batch?.ops ?? (entry ? [[entry.pos, entry.del, entry.ins] as Op] : []);
      const invalid = ops.some(([p, del, ins]) => a.headers.some(h => {
        if (p < h.end && p + del.length > h.start || ins && p < h.end && (p > h.start || p === h.start && !ins.endsWith('\n'))) return true;
        if (p + del.length <= h.start) { h.start += ins.length - del.length; h.end += ins.length - del.length; }
        return false;
      }));
      try {
        if (invalid) revoke(a, 'The reviewed target header changed');
        else {
          const now = headers(a, globalThis.EdBabelCore.tangleSourceIndex(b, a.base));
          if (now.length !== a.headers.length || now.some((h, i) => h.start !== a.headers[i].start || h.text !== a.headers[i].text))
            revoke(a, 'The reviewed target header changed');
        }
      } catch { revoke(a, 'The reviewed target headers can no longer be verified'); }
    }
    edited?.(b, entry, batch);
  };
}
