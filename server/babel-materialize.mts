// Session-only, frame-approved Babel outputs. The publisher never edits a target buffer in
// anticipation of a disk write. Its only trigger is an explicit save receipt from Buffers.
import fs from 'node:fs';
import path from 'node:path';
import { checkedSaves, checkSaveRevision, diskState, missingSaveRevision, newFileState, sameFormat, saveAtomic,
  type DiskFormat, type SaveRevision } from './files.mts';
import { expandHome, realPath, under } from './paths.mts';
import type { SBuf, SourceGrant } from './buffers.mts';
import type { Server, SchemeValue } from './main.mts';
import type { EditorFrame } from './session.mts';

interface Selection {
  source: SBuf; file: string; grant: SourceGrant; frame: EditorFrame; base: string; name: string; real: string;
}
interface Snapshot { ver: number; text: string; disk: DiskFormat; plan?: BabelTanglePlan }
interface Arm extends Selection {
  disk: DiskFormat; accepted: string; latest?: Snapshot; retire?: () => void;
}
const sameRevision = (a?: SaveRevision, b?: SaveRevision) => !!a && !!b && a.parent === b.parent && a.entry === b.entry && a.content === b.content;
const spelling = (file: string, name: string) => path.resolve(path.dirname(file), expandHome(name));
const reviewLimit = 1024 * 1024;

export function installMaterialization(srv: Server, serialize: (real: string, write: () => Promise<void>) => Promise<void>) {
  if (!checkedSaves) return;
  const { buffers: B, auth, Ed, L } = srv, S = L.S;
  const owners = new Map<string, Arm>(), outputs = new Map<SBuf, Set<Arm>>();
  const fail = (message: string): never => { throw new S.SchemeError('user-error', message, []); };
  const parsed = (name: string) => {
    const p = auth.parseId(name);
    if (p.kind !== 'file') return fail(`Not a file: ${name}`);
    return p;
  };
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
  function authority(a: Selection) {
    if (a.frame.closed || a.source.file !== a.file || a.source.ed.file !== a.file) fail('The approving frame or source changed');
    B.checkSourceWrite(a.source, a.grant, undefined, 'file');
    if (a.source.scopedWriter || auth.inState(a.file)) fail('Not a materializable source file');
    const src = fs.lstatSync(a.file, { bigint: true, throwIfNoEntry: false });
    if (src && (!src.isFile() || src.nlink !== 1n)) fail('Ambiguous source: a link or non-regular file');
    const p = parsed(spelling(a.file, a.name));
    if (p.real !== a.real) fail('The reviewed target path changed');
    if (auth.inState(a.real)) fail('Cannot materialize into daemon state');
    auth.checkRead(a.real); auth.checkWrite(a.real); auth.agent?.checkNamed(a.real);
    const st = fs.lstatSync(a.real, { bigint: true, throwIfNoEntry: false });
    if (a.real === a.file || (st && src && st.dev === src.dev && st.ino === src.ino)) fail('A note cannot tangle onto itself (source alias)');
    if (st && (!st.isFile() || st.nlink !== 1n)) fail('Ambiguous target: a link, hard-linked or non-regular file');
    return st;
  }
  function checkClaim(a: Selection) {
    const owner = owners.get(a.real);
    if (owner && owner !== a) fail(`${a.real} is already armed by ${owner.file}`);
    // Each target has at most one incoming edge. Follow that chain backwards from the
    // proposed source: reaching the proposed target would close a cycle.
    for (let file = a.file;;) {
      if (file === a.real) fail('Tangle outputs cannot form a cycle');
      const incoming = owners.get(file);
      if (!incoming) break;
      file = incoming.file;
    }
  }
  function planOutput(a: Selection, snap: Snapshot) {
    const plan = snap.plan ??= globalThis.EdBabelCore.babelTanglePlan({ text: snap.text, base: a.base });
    if ('error' in plan) return fail(plan.error);
    const entry = plan.files.find(([name]) => name === a.name);
    if (!entry) return fail(`${a.name} is no longer a tangle target of ${a.file}`);
    return { text: entry[1], files: plan.files };
  }
  // A dangling symlink to a missing target acquires a referent as a result of the
  // publication itself. This lookup is for detecting aliases, never granting access.
  function namesTarget(candidate: string, target: string): boolean {
    let seen: Set<string> | undefined;
    for (;;) {
      let p: ReturnType<typeof realPath>;
      try { p = realPath(candidate); } catch (e) { if (e.code === 'no_buffer') return false; throw e; }
      if (p.real === target) return true;
      if (p.exists || !p.symlink || seen?.has(p.real)) return false;
      (seen ??= new Set()).add(p.real);
      candidate = path.resolve(path.dirname(p.real), fs.readlinkSync(p.real));
    }
  }
  function distinct(a: Selection, files: [string, string][]) {
    for (const [other] of files)
      if (other !== a.name && namesTarget(spelling(a.file, other), a.real)) fail(`Multiple tangle names resolve to ${a.real}`);
  }
  function visiting(a: Selection) {
    const sb = B.byFile(a.real);
    if (sb) srv.debugger?.checkViewAccess(a.frame.client, sb.id);
    return sb;
  }
  function visitor(a: Selection, disk: DiskFormat, text: string, st: fs.BigIntStats | undefined) {
    const target = visiting(a);
    // SBuf.file is canonical at visit time. Another visited name can subsequently be
    // replaced with a symlink to the target, even without changing the target receipt.
    for (const sb of B.byJid.values()) {
      if (!sb.file || sb === target || sb === a.source) continue;
      const alias = fs.statSync(sb.file, { bigint: true, throwIfNoEntry: false });
      if (st && alias ? alias.dev === st.dev && alias.ino === st.ino : !st && !alias && namesTarget(sb.file, a.real))
        fail(`Ambiguous target visitor: ${sb.file}`);
    }
    if (target) {
      if (target.scopedWriter || target.modified || target.diskChanged || target.hold || target.history.entries.get(target.ver)?.pending)
        fail(`${a.real}: dirty or unsettled target visitor; its edits were kept`);
      B.checkSourceWrite(target, undefined, target.savedText === text ? undefined : [[0, target.savedText, text]], 'file');
      if (!sameRevision(disk.revision, target.fileState?.disk.revision) || !sameFormat(disk.format, target.ed.fileFormat))
        fail(`${a.real}: target visitor has a different accepted disk revision or coding`);
    }
    return target;
  }
  function baseline(a: Selection) {
    const st = authority(a);
    if (st) {
      const r = B.readVisited(a.real, undefined, visiting(a)?.fileState?.disk);
      if (r.disk.format.binary) fail(`${a.real}: binary tangle target`);
      return r;
    }
    const { disk } = newFileState(); disk.revision = missingSaveRevision(a.real);
    return { text: '', disk };
  }
  function unarm(a: Arm) {
    if (owners.get(a.real) !== a) return;
    owners.delete(a.real); a.retire?.(); delete a.latest;
    const set = outputs.get(a.source)!; set.delete(a); if (!set.size) outputs.delete(a.source);
  }
  const diff = (a: Selection, old: string, proposed: string): string => Ed.aiRewriteDiff(a.real, old, proposed, 0);
  function conflict(a: Arm, reason: string, proposed: string) {
    unarm(a);
    if (a.frame.closed) return;
    try { B.checkGrant(a.source, a.grant); auth.checkRead(a.file); auth.agent?.checkNamed(a.file); }
    catch {
      a.frame.client.send({ t: 'msg', frame: a.frame.id, level: 'error', text: 'Tangle disarmed: source access was revoked' });
      return;
    }
    let old = a.accepted;
    // Never follow a changed/now protected path just to explain a refusal. If it is
    // still authorized, compare with what was actually kept, not stale approval text.
    try {
      authority(a);
      const target = visiting(a);
      if (target?.modified) old = target.text;
      else {
        const current = baseline(a);
        authority(a); checkSaveRevision(a.real, current.disk.revision);
        old = current.text;
      }
    } catch { /* use last accepted output */ }
    let patch = diff(a, old.slice(0, reviewLimit), proposed.slice(0, reviewLimit));
    if (patch.length > reviewLimit || old.length > reviewLimit || proposed.length > reviewLimit)
      patch = patch.slice(0, reviewLimit) + '\n[diff truncated]';
    a.frame.client.send({ t: 'msg', frame: a.frame.id, level: 'error', text: `Disarmed ${a.file} → ${a.real}: ${reason}`, tangleDiff: patch });
  }
  const arm = L.D('%babel-arm-target', 'base target', 'Review and arm this source/target for this frame until disarmed or disconnected.', () => fail('Cannot ask for tangle approval here'));
  arm.where = 'server';
  arm.gen = function* ([base, name]: SchemeValue[]) {
    const c = sourceContext(S.str(base, '%babel-arm-target'), S.str(name, '%babel-arm-target'));
    const a = { ...c, real: parsed(spelling(c.file, c.name)).real };
    const version = a.source.ver, disk = a.source.fileState!.disk;
    const { text, files } = planOutput(a, { ver: version, text: a.source.text, disk });
    const before = baseline(a);
    function validate() {
      if (a.source.ver !== version || Ed.E.current !== a.source.ed || a.source.hold?.ops.length || a.source.history.entries.get(version)?.pending)
        fail('The source changed during tangle review');
      const st = authority(a); checkClaim(a); distinct(a, files);
      checkSaveRevision(a.file, disk.revision);
      visitor(a, before.disk, text, st); checkSaveRevision(a.real, before.disk.revision);
    }
    validate();
    if (before.text.length + text.length > reviewLimit) fail('Tangle exceeds the review size limit');
    const preview = `Source: ${JSON.stringify(a.file)}\nTarget: ${JSON.stringify(a.real)}\n${diff(a, before.text, text)}`;
    if (Buffer.byteLength(preview) > reviewLimit) fail('Tangle exceeds the review size limit');
    const answer = yield* srv.threads.askG(srv.threads.current, 'babel-tangle', 'Arm output on explicit source save? Type yes to arm: ', undefined, undefined, preview);
    if (answer?.review !== true || answer.approved !== true) return false;
    validate(); // No await from this revalidation through claiming the canonical destination.
    const binding: Arm = { ...a, disk: before.disk, accepted: before.text };
    binding.retire = a.frame.onClose(() => unarm(binding));
    owners.set(a.real, binding);
    const set = outputs.get(a.source) ?? new Set<Arm>(); set.add(binding); outputs.set(a.source, set);
    return a.real;
  };
  const disarm = L.D('%babel-disarm-target', 'base target', 'Withdraw the owning frame’s tangle-on-save approval.', ([base, name]: SchemeValue[]) => {
    const a = sourceContext(S.str(base, '%babel-disarm-target'), S.str(name, '%babel-disarm-target'));
    const bindings = outputs.get(a.source);
    // The reviewed name suffices even after a symlink or its enclosing directory vanished.
    for (const b of bindings ?? []) if (a.frame === b.frame && a.name === b.name) { unarm(b); return b.real; }
    const real = parsed(spelling(a.file, a.name)).real;
    for (const b of bindings ?? []) if (a.frame === b.frame && real === b.real) {
      unarm(b); return b.real;
    }
    return fail('This frame has no matching armed tangle target');
  });
  disarm.where = 'server';

  async function drain(a: Arm) {
    while (a.latest) {
      const snapshot = a.latest;
      let proposed = a.accepted;
      try {
        await serialize(a.real, async () => {
          if (a.latest !== snapshot) return;
          const { text, files } = planOutput(a, snapshot); proposed = text;
          const target = visiting(a);
          const publish = async () => {
            if (a.latest !== snapshot || a.source.disk !== snapshot.disk.identity) return;
            const check = () => {
              const st = authority(a); checkClaim(a); distinct(a, files);
              if (visitor(a, a.disk, text, st) !== target) fail('The target visitor changed');
            };
            check();
            if (a.disk.revision?.entry && a.accepted === text && (!target || target.text === text)) {
              checkSaveRevision(a.real, a.disk.revision); return;
            }
            const saved = saveAtomic(a.real, text, a.disk.format, a.disk, () => {
              checkSaveRevision(a.file, snapshot.disk.revision); check();
            });
            a.disk = { format: a.disk.format, coding: a.disk.coding, trailing: saved.trailing, identity: diskState(saved.stat), revision: saved.revision };
            a.accepted = text;
            if (target) await B.adoptMaterialized(target, { text, bytes: saved.bytes, disk: a.disk }, saved.hash);
          };
          if (target) await target.runFileOp(publish); else await publish();
        });
      } catch (e) {
        if (owners.get(a.real) === a) conflict(a, `source revision ${snapshot.ver}: ${e.message}`, proposed);
        return;
      }
      if (a.latest === snapshot) delete a.latest;
    }
  }
  B.on('explicitSave', (source, file, ver, text) => {
    const armed = outputs.get(source); if (!armed) return;
    const snap: Snapshot = { ver, text, disk: source.fileState!.disk };
    for (const a of armed) {
      if (a.file !== file) continue;
      const queued = !!a.latest; a.latest = snap;
      if (!queued) setImmediate(() => void drain(a));
    }
  });
  B.on('closed', (sb, client) => {
    for (const a of outputs.get(sb) ?? []) if (a.grant.client === client) unarm(a);
  });
  B.on('renamed', (from, to) => {
    for (const a of owners.values()) if ([a.file, a.real].some(f => under(f, from) || under(f, to)))
      conflict(a, 'A reviewed path moved', a.accepted);
  });
}
