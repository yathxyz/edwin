// Local files keep anchor context in a sidecar, independently of edit-history retention.
import { placeAnchor, PREFIX, QUOTE, refreshAnchors, shiftAnchors, validateAnchorInput, visibleAnchors } from '../../src/anchors-core.mts';
import type { Anchor } from '../../src/anchors-core.mts';
import { byteLength } from '../../server/ai-owner.mts';
import { jsonToScheme } from '../../server/scheme-values.mts';

const MAX_RECORD = 4 * 1024 * 1024;
const MAX_ANCHORS = 4096;

interface Sidecar {
  file: string;
  name: string;
  path: string;
  stamp: string | null;
  anchors: Anchor[];
  dirty: boolean;
  warned: boolean;
}

export function installStandaloneAnchors(protectedPath: (file: string) => boolean) {
  const { Ed, L, EdNativeHost: H, __n: N, EdOT: OT, Markdown } = globalThis, hooks = Ed.hooks;
  const root = H.join(H.STATE_DIR, 'anchors');
  const records = new WeakMap<EdBuffer, Sidecar>();
  const fail = (message: string): never => L.signal('user-error', message);
  function eligible(b: EdBuffer) {
    if (!b.file || b.shared || b.directory || b.fileFormat?.binary || Ed.host.private || hooks.remoteFiles?.isPath(b.file)) return null;
    const file = H.truename(b.file);
    return protectedPath(file) ? null : file;
  }
  function store(b: EdBuffer, s: Sidecar) {
    N.mkdirs(root, 0o700);
    if (N.lstat(root)?.kind !== 'dir') throw new Error('Anchor state is not a local directory');
    const lock = N.tryStateLock(`${s.path}.lock`, true);
    if (lock === null) throw new Error('Another editor is updating anchors');
    try {
      if (N.fileStamp(s.path) !== s.stamp) throw new Error('Anchor metadata changed; reopen the file before updating anchors');
      if (N.lstat(s.path)?.kind !== 'file' && !N.pathAbsent(s.path)) throw new Error('Anchor state is not a regular file');
      const record = JSON.stringify({ v: 1, file: s.file, text: N.aiSha256(b.text), anchors: s.anchors });
      if (byteLength(record) > MAX_RECORD) throw new Error('Anchor metadata exceeds its size limit');
      N.writeFile(s.path, record);
      s.stamp = N.fileStamp(s.path);
      s.dirty = false;
      s.warned = false;
    } finally { N.releaseStateLock(lock); }
  }
  function flush(b: EdBuffer, s: Sidecar) {
    if (!s.dirty || s.warned) return;
    try { store(b, s); }
    catch (e) { s.warned = true; console.warn('local-anchors', { error: Ed.errorText(e) }); }
  }
  function load(b: EdBuffer) {
    const old = existing(b);
    if (old) return old;
    const file = eligible(b);
    if (!file) return undefined;
    const path = H.join(root, `${N.aiSha256(file)}.json`), stamp = N.fileStamp(path);
    const s: Sidecar = { file, name: b.file!, path, stamp, anchors: [], dirty: false, warned: false };
    if (stamp !== null || !N.pathAbsent(path)) {
      const disk = Ed.host.files!.readRegularDisk!(path, MAX_RECORD);
      if (!disk || disk.binary) throw new Error('Unreadable anchor metadata');
      const record = JSON.parse(disk.text), invalid = () => new Error('Invalid anchor metadata');
      if (!record || record.v !== 1 || record.file !== file || typeof record.text !== 'string' || !/^[a-f0-9]{64}$/.test(record.text) ||
          !Array.isArray(record.anchors) || record.anchors.length > MAX_ANCHORS) throw invalid();
      const ids = new Set<string>();
      for (const a of record.anchors) {
        if (!a || typeof a.id !== 'string' || ids.has(a.id) || typeof a.quote !== 'string' || a.quote.length > QUOTE ||
            typeof a.prefix !== 'string' || a.prefix.length > PREFIX) throw invalid();
        validateAnchorInput(a.pos, a.label, a.id, byteLength);
        ids.add(a.id);
        const { id, pos, label, quote, prefix } = a;
        s.anchors.push({ id, pos, label, quote, prefix });
      }
      if (N.aiSha256(b.text) !== record.text) {
        refreshAnchors(s.anchors, b.rope, true); s.dirty = true;
        if (!b.modified) flush(b, s);
      }
    }
    records.set(b, s);
    return s;
  }
  const invalidate = () => { Markdown.MD.gen++; Ed.scheduleRender(); };
  const existing = (b: EdBuffer) => {
    const s = records.get(b);
    return b.file && !b.shared && !b.fileFormat?.binary && s?.name === b.file ? s : undefined;
  };
  function visible(b: EdBuffer) {
    try { return load(b)?.anchors ?? []; }
    catch { return []; } // Rendering a link must not fail because a sidecar cannot be read.
  }
  hooks.localAnchors = visible;
  const visited = hooks.visited, wrote = hooks.wrote, applied = hooks.applied, edited = hooks.edited;
  hooks.visited = (b, name, fresh) => {
    visited?.(b, name, fresh);
    if (!fresh) return;
    try { if (load(b)?.anchors.length) invalidate(); }
    catch (e) { console.warn('local-anchors', { error: Ed.errorText(e) }); }
  };
  hooks.wrote = (b, name) => {
    wrote?.(b, name);
    const s = existing(b);
    if (s) flush(b, s);
  };
  hooks.applied = (b, ops, origin) => {
    applied?.(b, ops, origin);
    const s = existing(b);
    if (!s?.anchors.length) return;
    shiftAnchors(s.anchors, ops, OT);
    refreshAnchors(s.anchors, b.rope, origin === 'disk');
    s.dirty = true;
    if (origin === 'disk' && !b.modified) flush(b, s);
  };
  hooks.edited = (b, entry, batch) => {
    edited?.(b, entry, batch);
    // Workspace edits announce their ops after this hook. A wholesale disk reload has no log entry.
    if (entry || b.log.at(-1)?.v === b.ver) return;
    const s = existing(b);
    if (!s?.anchors.length) return;
    refreshAnchors(s.anchors, b.rope, true); s.dirty = true;
    // Explicit reverts mark the buffer clean only after this hook returns.
    setTimeout(() => { if (!b.modified && existing(b) === s) flush(b, s); }, 0);
  };
  function state(b: EdBuffer) {
    let s: Sidecar | undefined;
    try { s = load(b); }
    catch (e) { return fail(Ed.errorText(e)); }
    if (!s) return fail('Persistent anchors need a local text file');
    return s;
  }
  L.D('anchor-add!', 'BUFFER POS [LABEL [ID]]', 'Add a persistent anchor to a local text-file buffer and return its id.', ([target, pos, label, id]: SchemeValue[]) => {
    const b = Ed.toBuffer(target), s = state(b);
    label = L.absent(label) ? undefined : label;
    id = L.absent(id) ? undefined : id;
    try {
      validateAnchorInput(pos, label, id, byteLength);
      if (s.anchors.length >= MAX_ANCHORS) throw new Error('Too many anchors in this file');
      const a = placeAnchor(s.anchors, b.rope, pos, label, id, OT.splitsPair, () => crypto.randomUUID());
      s.anchors.push(a);
      try { store(b, s); } catch (e) { s.anchors.pop(); throw e; }
      invalidate();
      return a.id;
    } catch (e) { return fail(Ed.errorText(e)); }
  });
  L.D('anchor-remove!', 'BUFFER ID', 'Remove the persistent anchor ID from a local text-file buffer.', ([target, id]: SchemeValue[]) => {
    const b = Ed.toBuffer(target), s = state(b);
    if (typeof id !== 'string') return fail('id must be a string');
    const at = s.anchors.findIndex(a => a.id === id);
    if (at < 0) return false;
    const [a] = s.anchors.splice(at, 1);
    try { store(b, s); } catch (e) { s.anchors.splice(at, 0, a); return fail(Ed.errorText(e)); }
    invalidate();
    return true;
  });
  L.D('buffer-anchors', '[BUFFER]', 'The persistent anchors of a local text-file buffer as alists, in zero-based text coordinates.', ([target]: SchemeValue[]) =>
    jsonToScheme(L.S, visibleAnchors(state(Ed.toBuffer(target)).anchors)));
}
