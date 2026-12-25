// Local Scheme image owner. It shares the journal with edwind, not the live runtime.
import { argToJSON, ImageStore, imageOptions, LOG_BUFFER, resultToScheme, type ImageStorage } from '../../src/image-store.mts';
import type { By } from '../../server/proto.mts';
import { byteLength } from '../../server/ai-owner.mts';

const MAX_IMAGE_FILE = 64 * 1024 * 1024;
const LOCAL_BY: By = { kind: 'frame', device: 'standalone' };

export function installStandaloneImage(configDir: string, loadInit: () => void, restart: (check?: true) => void) {
  const { Ed, L, EdNativeHost: H, EdSchemeDev, __n: N } = globalThis, { S } = L;
  // XDG directories may live under an aliased home or temp directory. Resolve
  // that configured prefix, but never follow links inside the image store.
  function configuredDirectory(path: string): string {
    const resolved = H.resolve(path), parent = H.dirname(resolved);
    if (!N.pathAbsent(resolved) || parent === resolved) return H.truename(resolved);
    return H.join(configuredDirectory(parent), resolved.slice(resolved.lastIndexOf('/') + 1));
  }
  const root = H.join(configuredDirectory(H.STATE_DIR), 'scheme-image'), boot = H.join(root, 'boot.json');
  const options = imageOptions(H.env);
  const configRoot = configuredDirectory(configDir);
  const report = (why: string, e: unknown) => Ed.message(`Scheme image: ${why}: ${Ed.errorText(e)}`);
  const fail = (why: string): never => L.signal('user-error', why);
  function dir(path: string, create: boolean) {
    if (create && N.pathAbsent(path)) N.mkdirs(path, 0o700);
    if (N.pathAbsent(path)) return false;
    if (N.lstat(path)?.kind !== 'dir' || H.truename(path) !== path) throw new Error('Image directory is not a local directory');
    return true;
  }
  function entry(file: string) {
    if (!dir(H.dirname(file), false) || N.pathAbsent(file)) return false;
    if (N.lstat(file)?.kind !== 'file' || H.truename(file) !== file) throw new Error('Image state must be a regular file, not a link');
    return true;
  }
  function read(file: string) {
    if (!entry(file)) return null;
    const bytes = N.readRegularFileBytes(file, MAX_IMAGE_FILE, true);
    if (!bytes) throw new Error('Image file cannot be read');
    // Decode an incomplete final multibyte sequence without dropping the preceding complete entries.
    return (N as EdNatives & { decodeUtf8(bytes: Uint8Array, normalize: false, replace: true): string }).decodeUtf8(bytes, false, true);
  }
  const storage: ImageStorage = {
    join: H.join, read,
    append(file, text) {
      entry(file);
      if ((N.lstat(file)?.size ?? 0) + byteLength(text) > MAX_IMAGE_FILE) throw new Error('Image state exceeds its size limit');
      N.appendFile(file, text, true);
    },
    replace(file, text) {
      entry(file);
      if (byteLength(text) > MAX_IMAGE_FILE) throw new Error('Image state exceeds its size limit');
      N.writeFile(file, text);
    },
    archive(file, destination) { entry(file); entry(destination); N.rename(file, destination); },
    remove(file) { if (entry(file)) N.remove(file); },
    list: directory => dir(directory, false) ? N.readDir(directory).map(([name]) => name) : [],
    exists: entry,
    mkdir: directory => { dir(directory, true); },
    bytes: byteLength, hash: N.aiSha256, epoch: () => crypto.randomUUID().replace(/-/g, '').slice(0, 16),
  };
  let safe: string | undefined, usable = true, replaying = false;
  const store = new ImageStore(root, storage, options, { scheme: () => S, build: () => null,
    changed() {}, warning: report });
  function lock<T>(fn: () => T): T {
    if (!usable) return fail('Local image state is unavailable');
    dir(root, true);
    const lease = N.tryStateLock(H.join(root, 'image.lock'), true);
    if (lease === null) return fail('Another editor is updating the local image; retry');
    try {
      const problems = new Map(store.entries.filter(e => e.failed).map(e => [e.gen, e]));
      store.load();
      for (const e of store.entries) {
        const old = problems.get(e.gen);
        if (old?.at === e.at && old.form === e.form) e.failed = old.failed;
      }
      return fn();
    } finally { N.releaseStateLock(lease); }
  }
  function record(forms: SchemeValue[], check = false) {
    const texts: string[] = [];
    for (const form of forms) {
      if (!store.isDefinitional(form)) continue;
      const text = S.write(form), bytes = byteLength(text);
      if (bytes > options.entryBytes) fail(`An image form exceeds the ${options.entryBytes >> 10} KiB limit`);
      texts.push(text);
    }
    if (!texts.length || check) return [];
    return lock(() => {
      store.ensureEpoch();
      const gens = texts.map(text => BigInt(store.append(text, LOCAL_BY).gen));
      if (store.overLimit()) store.compact({ auto: true });
      return gens;
    });
  }
  L.D('%image-server?', '', '#f in a standalone Scheme image.', () => false);
  L.D('%image-local?', '', '#t in a standalone Scheme image.', () => true);
  L.D('%declare-definitional', 'symbol', 'Treat evaluated forms with this head as image definitions.', ([head]) => {
    const sym = S.sym(head, 'declare-definitional'); store.heads.add(sym.name); return sym;
  });
  L.D('%image-record', 'text [check]', 'Persist already evaluated definitional forms; CHECK validates without writing.', ([text, check]) => {
    const forms = L.readAll(S.str(text, '%image-record'));
    if (!forms.length || forms.some(f => !store.isDefinitional(f))) return fail('%image-record expects definitional forms');
    const checking = check !== undefined && check !== false, gens = record(forms, checking);
    return checking ? true : S.listOf(gens);
  });
  L.D('%image-command', 'name . args', 'Manage the current Scheme image.', ([name, ...values]) => {
    if (replaying) return fail('Image commands cannot run while the image replays');
    const command = name instanceof S.Sym ? name.name : S.str(name, '%image-command');
    const args = values.map(value => argToJSON(S, value));
    const force = (value: unknown) => { if (value !== true) fail(`${command} needs confirmation`); };
    const result = lock(() => {
      switch (command) {
        case 'image-log': {
          L.call('%show-special', [LOG_BUFFER, store.render(safe)]);
          return { buf: `name:${LOG_BUFFER}`, entries: store.entries.length, gen: store.gen };
        }
        case 'image-entries': return store.list();
        case 'image-problems': return store.problems();
        case 'image-compact': return store.compact();
        case 'image-reset': force(args[0]); return store.reset();
        case 'image-save-to-init': force(args[0]); return store.saveToInit(configRoot);
        case 'image-revert-entry': {
          if (!Number.isSafeInteger(args[0])) return fail('image-revert-entry needs a generation number');
          return store.revertEntry(args[0] as number) ?? fail(`No image entry with generation ${args[0]}`);
        }
        case 'image-checkpoint':
          return store.checkpoint({ label: typeof args[0] === 'string' ? args[0] : null, by: LOCAL_BY }).generation;
        case 'image-generations': return store.generations();
        case 'image-rollback': {
          force(args[1]);
          if (!Number.isSafeInteger(args[0])) return fail('image-rollback needs a generation number');
          if (args[2] === true) restart(true);
          const rolled = store.rollback(args[0] as number, LOCAL_BY) ?? fail(`No image generation ${args[0]}`);
          if (args[2] === true) restart();
          return rolled;
        }
        case 'image-restart': force(args[0]); restart(); return true;
        default: return fail(`Unknown image command ${command}`);
      }
    });
    return resultToScheme(S, result);
  });
  try {
    lock(() => {
      let unsettled = 0;
      const forced = H.env('EDWIN_IMAGE_SAFE') === '1';
      try { unsettled = Number(JSON.parse(storage.read(boot) ?? '{}').unsettled) || 0; } catch { /* a torn marker */ }
      if (forced) safe = 'EDWIN_IMAGE_SAFE=1';
      else if (unsettled >= 2) safe = `${unsettled} starts ended before replay finished`;
      const track = !!safe || store.entries.length > 0 || !N.pathAbsent(H.join(configRoot, 'init.scm'));
      if (track) storage.replace(boot, JSON.stringify({ unsettled: unsettled + 1 }));
      // Safe mode skips user init and replay, not shipped commands named by -f.
      if (safe) Ed.loadDeferredConfig();
      else {
        loadInit();
        replaying = true;
        try {
          if (store.entries.length) Ed.proc.replay(() => {
            const failed = store.replayEntries(form => {
              try { L.resetOps(); L.evalText(form); } finally { L.resetOps(); S.resetStack(); }
            }, Ed.errorText);
            if (!failed) store.checkpointQuiet('start');
          });
        } finally { replaying = false; }
      }
      if (track) storage.replace(boot, '{"unsettled":0}');
    });
    if (safe) Ed.message(`Scheme image safe mode (${safe}); M-x image-generations, image-rollback, image-restart`);
  } catch (e) {
    usable = false;
    report('local log unavailable', e);
    loadInit();
  }
  /* What every start runs by itself needs no entry, which would win over the file from then on: a buffer that
     visits a file of the configuration folder, and the whole of a shipped file. */
  const roots = [H.resolve(configDir), configRoot];
  function runsAtStart({ buf, text }: EdSchemeRequest) {
    if (!buf) return false;
    if (buf.shippedConfig !== undefined) return text.length === buf.rope.length;
    if (!buf.file) return false;
    const dir = H.resolve(H.dirname(buf.file)), real = configuredDirectory(dir);
    return roots.some(root => [dir, real].some(d => d === root || d.startsWith(root + '/')));
  }
  /* The name a definition gives a value, or what else it is about (a keymap, a hook). */
  function subject(form: SchemeValue) {
    const what = form instanceof S.Pair && form.cdr instanceof S.Pair ? form.cdr.car : form;
    return S.write(what instanceof S.Pair ? what.car : what);
  }
  EdSchemeDev.recordDefinitions = (forms, req) => {
    if (!usable || replaying) return;
    try {
      /* But an entry the image has already runs after the file: what was just evaluated has to follow it. */
      if (runsAtStart(req)) {
        const kept = new Set(store.entries.map(e => subject(L.read(e.form))));
        forms = forms.filter(form => kept.has(subject(form)));
      }
      record(forms);
    }
    catch (e) { report('definitions were not recorded', e); }
  };
}
