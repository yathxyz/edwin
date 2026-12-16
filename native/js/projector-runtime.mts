// Standalone's projector owns its credential, native HTTP job and lifetime state lease.
import { acceptedStatus, ANSWER_BYTES, NoteProjector, REQUEST_TIMEOUT_MS, RETRY_MIN_MS, SETTLE_MS, TAG } from '../../src/note-projector.mts';
import type { StandaloneNotes } from './notes-runtime.mts';

interface ProjectorNatives extends EdNatives {
  aiHttpUrl(url: string): { protocol: string; hostname: string; origin: string; pathname: string } | null;
  aiHttpStart(url: string, method: string, headers: Record<string, string>, body: string, deadlineMs: number, maxBytes: number): number;
  aiHttpPoll(id: number): { status?: number; chunk?: Uint8Array; done?: boolean; error?: boolean } | null;
  aiHttpCancel(id: number): void;
}
const N = globalThis.__n as ProjectorNatives;
const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const CREDENTIAL = /^[a-z0-9-]{1,32}$/;
const obj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

// Model and Scheme-facing transports must not read the reserved file, even if a model
// accidentally names it and projector validation consequently disables publishing.
export function brainProjectionCredential(brain: unknown) {
  return obj(brain) && typeof brain.credential === 'string' && CREDENTIAL.test(brain.credential) ? brain.credential : null;
}

function projectionConfig(raw: unknown, models: unknown) {
  if (raw === undefined) return null;
  if (!obj(raw)) throw new Error('brain must be an object');
  if (raw.projector === undefined || raw.projector === 'daemon') return null;
  if (raw.projector !== 'standalone') throw new Error('brain.projector must be "daemon" or "standalone"');
  const { url, credential, tags = [], noteTags = [] } = raw;
  const otherCredentials = ['readCredential', 'taskCredential', 'notesCredential', 'reviewsCredential'];
  const keys = new Set(['projector', 'url', 'credential', 'tags', 'noteTags', ...otherCredentials]);
  if (Object.keys(raw).some(k => !keys.has(k))) throw new Error('unknown field in brain');
  if (typeof credential !== 'string' || !CREDENTIAL.test(credential)) throw new Error('brain.credential must be a credential name');
  for (const k of otherCredentials) {
    const value = raw[k];
    if (value !== undefined && (typeof value !== 'string' || !CREDENTIAL.test(value) || value === credential))
      throw new Error(`brain.${k} must be a separate credential name`);
  }
  if (obj(models) && (obj(models.credentials) && Object.hasOwn(models.credentials, credential) ||
    Object.values(models).some(m => obj(m) && m.credential === credential)))
    throw new Error('brain.credential must not be a models credential');
  const validTags = (values: unknown): values is string[] => Array.isArray(values) && values.every(t => typeof t === 'string' && TAG.test(t));
  if (!validTags(tags) || !validTags(noteTags)) throw new Error('brain.tags and brain.noteTags must contain valid Brain tags');
  const base = typeof url === 'string' && !url.includes('?') ? N.aiHttpUrl(url) : null;
  if (!base) throw new Error('brain.url must be an HTTP(S) base URL without a query or fragment');
  if (base.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
    throw new Error('standalone brain.url permits plain HTTP only to loopback');
  const endpoint = `${base.origin}${base.pathname}${base.pathname.endsWith('/') ? '' : '/'}v1/projection`;
  if (!N.aiHttpUrl(endpoint)) throw new Error('brain.url is too long');
  return { endpoint, credential, tags };
}

export function installStandaloneProjector(notes: StandaloneNotes, brain: unknown, models: unknown, stateDir: string | undefined,
  readCredential: (name: string) => string | null) {
  const H = globalThis.EdNativeHost;
  function log(level: 'info' | 'warn' | 'error', fields: Record<string, string | number>) {
    console[level]('standalone-projector', fields);
  }
  let cfg: ReturnType<typeof projectionConfig>, state: string;
  try {
    cfg = projectionConfig(brain, models);
    if (!cfg) return;
    if (stateDir !== undefined && (!stateDir || /[\0\ud800-\udfff]/u.test(stateDir) || globalThis.Ed.hooks.remoteFiles?.isPath(stateDir) ||
      !(stateDir.startsWith('~/') || stateDir.startsWith('/') || N.windows() && /^(?:[a-z]:[/\\]|\\\\)/i.test(stateDir))))
      throw new Error('stateDir must be an absolute local path');
    state = H.resolve(stateDir ?? H.STATE_DIR);
  } catch (e) { log('warn', { config: e instanceof Error ? e.message : 'invalid standalone projection settings' }); return; }
  const { endpoint, credential, tags } = cfg;
  const file = H.join(state, 'standalone-projector.json'), lock = H.join(state, 'standalone-projector.lock');
  let projector: NoteProjector | null = null, rejectedScope: string | null = null, contended = false, failed = false;
  let job: number | null = null;
  async function send(body: string) {
    const token = readCredential(credential);
    if (!token || !/^[!-~]+$/.test(token)) throw new Error('the projector credential is not readable');
    const id = job = N.aiHttpStart(endpoint, 'POST', { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body, REQUEST_TIMEOUT_MS, ANSWER_BYTES);
    let status = 0, bytes: Uint8Array | undefined, used = 0;
    try {
      while (job === id) {
        const event = N.aiHttpPoll(id);
        if (!event) { await new Promise<void>(r => setTimeout(r, 8)); continue; }
        if (event.error) break;
        if (event.status !== undefined) status = event.status;
        if (event.done) return acceptedStatus(status, bytes ? N.decodeUtf8(bytes.subarray(0, used)) ?? '' : '');
        if (event.chunk && (status < 200 || status >= 300)) {
          bytes ??= new Uint8Array(ANSWER_BYTES);
          bytes.set(event.chunk, used);
          used += event.chunk.length;
        }
      }
      throw new Error('Brain projection transport failed');
    } finally { job = null; N.aiHttpCancel(id); }
  }
  const timing = (name: string, fallback: number) => {
    const value = Number(H.env(name));
    return Number.isSafeInteger(value) && value > 0 && value <= 60_000 ? value : fallback;
  };
  notes.watchProjection(changed => {
    if (projector) { if (changed) projector.schedule(); return; }
    const root = notes.projectionRoot();
    if (!root) return;
    const scope = N.aiSha256(JSON.stringify([endpoint, credential, root.path, root.key]));
    if (scope === rejectedScope) return;
    let lease: number | null = null;
    try {
      N.mkdirs(state);
      if (N.lstat(state)?.kind !== 'dir') throw new Error('projection state directory is not a local directory');
      lease = N.tryStateLock(lock, true);
      if (lease === null) {
        if (!contended) log('info', { owner: 'another standalone editor is publishing notes' });
        contended = true;
        return;
      }
      const p = new NoteProjector({
        files: notes.files,
        saved: (id, e) => notes.projectionSaved(id, e),
        current: (id, e) => notes.projectionCurrent(id, e),
        absent: id => notes.projectionAbsent(id),
        ready() {
          const current = notes.projectionRoot();
          return !!current && current.path === root.path && current.key === root.key;
        },
        sha256: N.aiSha256,
        readLedger() {
          const bytes = N.readRegularFileBytes(file, MAX_LEDGER_BYTES);
          if (bytes === null && N.pathAbsent(file)) return null;
          const text = bytes && N.decodeUtf8(bytes);
          if (text == null) throw new Error('cannot read standalone projection ledger');
          return text;
        },
        writeLedger(text) {
          if (N.lstat(file)?.kind !== 'file' && !N.pathAbsent(file)) throw new Error('standalone projection ledger must be a regular file');
          N.writeFile(file, text);
        },
        send,
        cancel() { if (job !== null) { N.aiHttpCancel(job); job = null; } },
        timer(fn, ms) { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
        log,
      }, tags, scope, timing('EDWIND_PROJECTOR_SETTLE_MS', SETTLE_MS), timing('EDWIND_PROJECTOR_RETRY_MS', RETRY_MIN_MS));
      if (!p.load()) {
        log('warn', { ledger: 'standalone ledger is unreadable or belongs to a different notes root or Brain destination' });
        rejectedScope = scope;
        return;
      }
      projector = p;
      lease = null; // V8 keeps the OS lock until this editor exits.
      p.started = true;
      p.schedule(0);
    } catch { if (!failed) log('warn', { owner: 'cannot acquire standalone projection state' }); failed = true; }
    finally { if (lease !== null) N.releaseStateLock(lease); }
  });
}
