/* The rest of the daily desktop stack: savehist and prescient persistence, the save-place and recentf stores,
   yasnippet, the Modus theme commands, project inventory and search,
   the which-key delay, Evil state cursors and snipe highlights.
   Loads before evil-ex.ts (boot evaluates init.scm, which uses define-snippet and the
   variables below), so hooks that evil-ex.ts sets are wrapped once the page has loaded. */
(function () {
'use strict';
type StackSnippet = { template: string; doc: string };
type StackSavehist = { kinds?: Record<string, unknown>; mini?: unknown; ex?: unknown; search?: unknown; kills?: unknown };
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, signal, truthy, listOf, arr, NIL, Sym } = L;
const { D } = L;
const cur = () => E.current;
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const nameOf = (x: SchemeValue) => x instanceof Sym ? x.name : str(x);
const host = Ed.host, page = host.page;
const whenLoaded = (f: () => void) => host.whenLoaded(f);

/* ---------- small persistent tables beside the files (the host's storage, in memory when it is unavailable) ---------- */
const mem = new Map<string, unknown>();
const Meta = {
  get(k: string, dflt: unknown): unknown { try { const v = host.storage.get('edwin:' + k); if (v !== null) return JSON.parse(v); } catch (e) { /* fall through */ } return mem.has(k) ? mem.get(k) : dflt; },
  set(k: string, v: unknown) { mem.set(k, v); try { host.storage.set('edwin:' + k, JSON.stringify(v)); } catch (e) { /* in memory only */ } },
};
/* A write that waits MS and runs once for a burst of calls. flush() runs a pending one now: the
   page flushes them all when it is hidden or closed, as Emacs saves from kill-emacs-hook. */
const pending = new Set<() => void>();
const later = (f: () => void, ms: number) => {
  let h: number | null = null;
  const run = () => { if (h) { clearTimeout(h); h = null; } pending.delete(run); f(); };
  const call = (wait = ms) => { if (h) return; pending.add(run); h = setTimeout(run, wait); };
  call.flush = () => { if (h) run(); };
  return call;
};
/* The tables are read when this file loads, and read again by Ed.reloadPersistent() on a host whose storage
   was not there yet when the core loaded (the desktop shell's startup snapshot, DT1). A reader replaces what
   it reads into, so reading twice changes nothing. */
const readers: (() => void)[] = [];
const persistent = (f: () => void) => { readers.push(f); f(); };
Ed.reloadPersistent = () => { for (const f of readers) { try { f(); } catch (e) { console.error(e); } } };
/* Change the stored text of KEY. Where the storage is shared with other Edwins, UPDATE may run again on what one of
   them has just written. WRITTEN is called when the change is in the storage, FAILED when it could not be written. */
let refused = '';
function rewrite(key: string, update: (value: string | null) => string, written?: () => void, failed?: () => void) {
  const storage = host.storage;
  try {
    if (storage.update) {
      const committed = storage.update(key, update);
      if (committed) void committed.then(written, e => {
        const why = String(e);
        if (why !== refused) console.error(refused = why); // Not at every new attempt.
        failed?.();
      });
      else written?.();
    } else { storage.set(key, update(storage.get(key))); written?.(); } // The in-process Node host is synchronous.
  } catch (e) { console.error(e); }
}
const RETRY = 10_000;
let leaving = false;
const flushAll = () => {
  leaving = true;
  for (const run of [...pending]) { try { run(); } catch (e) { console.error(e); } }
  leaving = false;
};
host.onSuspend(flushAll);

/* What a command wants to find again at the next start: small values, each under a key of its own. */
L.D('kept-value', 'KEY [DEFAULT]', 'The value kept under the string KEY over restarts, or DEFAULT.', ([key, dflt]: SchemeValue[]) => {
  const v = Meta.get('kept:' + str(key), null) as { symbol?: string; value?: string | number | boolean } | null;
  return v === null ? (L.absent(dflt) ? false : dflt) : v.symbol !== undefined ? intern(v.symbol) : v.value as SchemeValue;
});
L.D('kept-value!', 'KEY VALUE', 'Keep VALUE, a string, a number, a boolean or a symbol, under the string KEY over restarts.', ([key, value]: SchemeValue[]) => {
  if (!(value instanceof Sym) && !['string', 'number', 'boolean'].includes(typeof value)) return L.signal('wrong-type-argument', 'Only a string, a number, a boolean or a symbol can be kept', value);
  Meta.set('kept:' + str(key), value instanceof Sym ? { symbol: value.name } : { value });
  return value;
});

L.defvar('savehist-mode', true, 'Non-#f keeps the minibuffer histories (M-x, files, buffers, ex, search) across reloads.');
L.defvar('savehist-additional-variables', listOf([intern('kill-ring'), intern('search-ring')]), 'What savehist keeps besides the minibuffer histories: kill-ring (the last 40 kills) and search-ring.');
L.defvar('prescient-persist-mode', true, 'Non-#f keeps the prescient frequency table (M-x, buffers, files) across reloads.');
L.defvar('which-key-idle-delay', 1.0, 'Seconds a prefix key waits before its bindings are listed in the echo area.');
L.defvar('evil-want-C-u-delete', true, 'Non-#f: C-u in Insert state deletes back to the indentation; #f: C-u is the prefix argument (init.scm binds it).');
L.defvar('evil-undo-system', intern('undo-redo'), "Edwin's undo tree: u undoes, C-r redoes along the preferred branch.");
L.defvar('evil-respect-visual-line-mode', true, 'Non-#f: j and k move by screen lines in buffers where visual-line-mode is on (init.scm binds the -visual-line motions).');
L.defvar('evil-snipe-scope', intern('visible'), 's and S (and f, F, t, T under evil-snipe-override-mode) look in the visible part of the buffer (the only scope Edwin searches).');
L.defvar('evil-snipe-repeat-scope', intern('whole-visible'), '; and , repeat a snipe over the visible part of the buffer; whole-visible also highlights every visible match.');

/* ---------- savehist: minibuffer histories survive a reload ---------- */
function extra(name: string) { try { return arr(L.get('savehist-additional-variables')).some(x => x instanceof Sym && x.name === name); } catch (e) { return false; } }
{
  const strings = (a: unknown): string[] => (Array.isArray(a) ? a.filter(s => typeof s === 'string') : []);
  const fill = (a: string[], v: unknown) => { a.length = 0; a.push(...strings(v)); };
  persistent(() => {
    const saved = Meta.get('savehist', null) as StackSavehist | null;
    if (!saved || typeof saved !== 'object') return;
    for (const [k, v] of Object.entries(saved.kinds || {})) fill(Ed.historyFor(k), v);
    fill(E.history, saved.mini);
    if (E.exHistory) fill(E.exHistory, saved.ex);
    if (extra('search-ring')) fill(Ed.historyFor('vim-search'), saved.search);
    if (extra('kill-ring') && !E.killRing.length) E.killRing.push(...strings(saved.kills));
  });
  const write = () => {
    if (!truthy(L.get('savehist-mode'))) return;
    const kinds: Record<string, string[]> = {};
    for (const [k, v] of Ed.histories) if (k !== 'vim-search' && v.length) kinds[k] = v.slice(0, 100);
    Meta.set('savehist', { kinds, mini: E.history.slice(0, 100), ex: (E.exHistory || []).slice(0, 100),
      search: extra('search-ring') ? Ed.historyFor('vim-search').slice(0, 100) : [], kills: extra('kill-ring') ? strings(E.killRing.slice(0, 40)) : [] });
  };
  const save = later(write, 500);
  const prev = H.miniExit;
  H.miniExit = m => { if (prev) prev(m); save(); };
  /* The kill ring changes without the minibuffer: it is written when the page (or the process) goes away. */
  host.onSuspend(write);
}

/* ---------- prescient-persist-mode: the frequency table behind M-x, buffers and files ---------- */
{
  const key = 'edwin:prescient', storage = host.storage;
  const decode = (text: string | null): EdPrescientState => {
    if (text) {
      try {
        const saved = JSON.parse(text) as EdPrescientState | null;
        if (saved?.kinds && typeof saved.kinds === 'object' && !Array.isArray(saved.kinds)) {
          /* Prototype-free tables, so __proto__ is a candidate like any other. */
          const kinds = Object.setPrototypeOf(saved.kinds, null);
          for (const kind in kinds) {
            const table = kinds[kind];
            if (table && typeof table === 'object' && !Array.isArray(table)) Object.setPrototypeOf(table, null);
            else delete kinds[kind];
          }
          return { tick: Number(saved.tick) || 0, kinds };
        }
      } catch (e) { /* Missing or unreadable history starts empty. */ }
    }
    return { tick: 0, kinds: Object.create(null) };
  };
  persistent(() => {
    const saved = decode(storage.get(key));
    Ed.prescient.kinds = saved.kinds; Ed.prescient.tick = saved.tick;
  });
  let choices: [string, string][] = [];
  const flush = later(() => {
    if (!choices.length) return;
    const batch = choices, { kinds } = Ed.prescient, closing = leaving && host.asyncFiles; choices = [];
    if (!truthy(L.get('prescient-persist-mode'))) return;
    /* A page that closes does not see its transaction through: it leaves the choices to the next page. */
    if (closing) Meta.set('prescient-left', [...Meta.get('prescient-left', []) as typeof batch, ...batch]);
    const settled = () => { if (closing) Meta.set('prescient-left', []); };
    rewrite(key, text => {
      const saved = decode(text);
      for (const [kind, candidate] of batch) Ed.prescient.bump(saved, kind, candidate);
      return JSON.stringify(saved);
    }, settled, () => {
      settled();
      if (Ed.prescient.kinds === kinds) { choices = [...batch, ...choices]; flush(RETRY); } // Not forgotten since.
    });
  }, 500);
  const left = Meta.get('prescient-left', []) as typeof choices;
  if (left.length) {
    Meta.set('prescient-left', []);
    for (const [kind, candidate] of left) Ed.prescient.bump(Ed.prescient, kind, candidate);
    choices = left; flush();
  }
  Ed.prescient.save = (kind, candidate) => { choices.push([kind, candidate]); flush(); };
  D('prescient-forget!', '', 'Empty the prescient frequency table.', () => {
    choices.length = 0;
    Ed.prescient.kinds = Object.create(null); Ed.prescient.tick = 0;
    rewrite(key, () => 'null');
    return false;
  });
}

/* ---------- save-place and recentf: the stores ----------
   The policy is Scheme (scm/save-place.scm): what is recorded and when, the limits, the ignored files and when point
   is put back. Here are the stores: edwin:places maps a file to its 0-based point, the least recently visited first;
   edwin:recentf lists files, the most recently visited first. Scheme never names a path, and acts only during an
   event the host reports: a visit or write (find-file-functions, after-write-functions) or the end of a command in a
   file buffer (save-place-to-alist). The primitives take that event's buffer and act on the file the host named.
   Other Edwins write the same stores: each adds what it recorded since its last write to what is stored by then, and
   takes over the result, so none erases another's. */
const STORE_MAX_ENTRIES = 5000, STORE_MAX_PATH = 4096, STORE_MAX_BYTES = 1 << 22;
const places = new Map<string, number>();
let recent: string[] = [];
/* Not known to be stored yet: the files whose point was recorded, those visited, the latest last, and those
   recentf-cleanup forgot, each with the number of its record. */
const newPlaces = new Map<string, number>(), newRecent = new Map<string, number>(), forgotten = new Map<string, number>();
let records = 0;
const record = (to: Map<string, number>, f: string) => { to.delete(f); to.set(f, ++records); };
const stored = (upTo: number, ...from: Map<string, number>[]) => {
  for (const m of from) for (const [f, n] of m) if (n <= upTo) m.delete(f);
};
const storable = (f: unknown): f is string => typeof f === 'string' && f !== '' && f.length <= STORE_MAX_PATH;
/* The UTF-8 length of S. */
function utf8Length(s: string) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
    else n += 3;
  }
  return n;
}
/* The table in TEXT, the stored text of K: NONE when there is none, null when it is not JSON or is larger than
   STORE_MAX_BYTES. The text checked is the text parsed. */
function parseStore(k: string, text: string | null, none: object): unknown {
  if (text === null) return mem.has(k) ? null : none;
  if (text.length > STORE_MAX_BYTES || (text.length * 3 > STORE_MAX_BYTES && utf8Length(text) > STORE_MAX_BYTES)) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}
/* A store that cannot be read, or holds the wrong shape, is null here and leaves what is in memory as it is: the last
   sound state is what the next write publishes. Unsound entries in a sound shape are dropped. */
function storedPlaces(text: string | null): [string, number][] | null {
  const v = parseStore('places', text, {});
  return v && typeof v === 'object' && !Array.isArray(v)
    ? Object.entries(v).filter(([f, pt]) => storable(f) && Number.isSafeInteger(pt) && pt >= 0).slice(-STORE_MAX_ENTRIES) : null;
}
function storedRecent(text: string | null): string[] | null {
  const v = parseStore('recentf', text, []);
  return Array.isArray(v) ? [...new Set((v as unknown[]).filter(storable))].slice(0, STORE_MAX_ENTRIES) : null;
}
/* A page that closes does not see its transaction through: it leaves the result in the cache, which the next page reads. */
function rewriteStore(key: string, update: (value: string | null) => string, written: () => void, failed: () => void) {
  if (leaving && host.asyncFiles) host.storage.set(key, update(host.storage.get(key)));
  rewrite(key, update, written, failed);
}
const putPlaces = (entries: Iterable<[string, number]>) => { for (const [f, pt] of entries) { places.delete(f); places.set(f, pt); } };
persistent(() => {
  let p: [string, number][] | null, r: string[] | null;
  try { p = storedPlaces(host.storage.get('edwin:places')); r = storedRecent(host.storage.get('edwin:recentf')); } catch (e) { return; }
  if (p) { places.clear(); putPlaces(p); }
  if (r) recent = r;
});
const fsys = (): Partial<EdHostFiles> | null => host.files || null;
const label = (f: string) => (fsys() && fsys()!.label ? fsys()!.label!(f) : f);
/* How many of NEWEST (the most recent first) fit in STORE_MAX_BYTES of JSON, with room for a point each. */
const fitting = (newest: string[]) => {
  let n = 0, bytes = 2;
  for (const f of newest) { bytes += utf8Length(JSON.stringify(f)) + 24; if (bytes > STORE_MAX_BYTES) break; n++; }
  return n;
};
/* A limit as a count from 0 to STORE_MAX_ENTRIES, read as the TypeScript read save-place-limit and
   recentf-max-saved-items: Number(x), DFLT when that is 0 or not a number, then floored. */
function limitOf(x: SchemeValue, dflt: number) {
  const n = typeof x === 'number' || typeof x === 'bigint' || typeof x === 'string' || typeof x === 'boolean' ? Number(x) : NaN;
  return Math.max(0, Math.min(STORE_MAX_ENTRIES, Math.floor(n || dflt)));
}
/* How many files save-place and recentf keep: the limits Scheme last recorded with. */
let placesMax = STORE_MAX_ENTRIES, recentMax = STORE_MAX_ENTRIES;
const savePlaces = later(() => {
  let upTo = 0;
  rewriteStore('edwin:places', text => {
    upTo = records;
    const added = [...newPlaces.keys()].filter(f => places.has(f)).map((f): [string, number] => [f, places.get(f)!]);
    putPlaces(storedPlaces(text) ?? []); putPlaces(added);
    /* Drop files deleted from the store and not open in a buffer, then the oldest past the limit and past what fits. */
    if (!fsys() && !host.asyncFiles) {
      const all = new Set(Ed.Store.list());
      for (const b of E.buffers) if (b.file) all.add(b.file);
      for (const f of [...places.keys()]) if (!all.has(f)) places.delete(f);
    }
    const keys = [...places.keys()], keep = Math.min(placesMax, fitting(keys.slice().reverse()));
    for (const f of keys.slice(0, keys.length - keep)) places.delete(f);
    const all = Object.fromEntries(places);
    mem.set('places', all);
    return JSON.stringify(all);
  }, () => stored(upTo, newPlaces), () => savePlaces(RETRY));
}, 2000);
const saveRecent = later(() => {
  let upTo = 0;
  rewriteStore('edwin:recentf', text => {
    upTo = records;
    const all = [...new Set([...[...newRecent.keys()].reverse(), ...storedRecent(text) ?? recent])].filter(f => !forgotten.has(f)).slice(0, recentMax);
    all.length = Math.min(all.length, fitting(all));
    mem.set('recentf', all);
    recent = all;
    return JSON.stringify(all);
  }, () => stored(upTo, newRecent, forgotten), () => saveRecent(RETRY));
}, 500);

/* The event the host is reporting to Scheme: its buffer, the file the host named, and for a visit whether it was
   fresh and where the visit left point. */
type StoreEvent = { b: EdBuffer; file: string; fresh?: boolean; pt?: number };
let event: StoreEvent | null = null;
/* The file BUFFER stands for: the current event's file, when BUFFER is that event's, is live and the file is one
   the stores can hold; else null. */
function storeKey(x: SchemeValue, who: string): string | null {
  if (!(x instanceof Ed.Buffer)) return signal('wrong-type-argument', who + ': expected a buffer, got', x);
  return event && event.b === x && Ed.bufferLive(event.b) && storable(event.file) ? event.file : null;
}
D('%save-place-restore!', 'BUFFER', 'On a fresh visit, put point in BUFFER back where save-place remembers it for the file visited, clamped to the buffer, unless point has moved since the visit set it. #t when it did. Only during find-file-functions for that visit.',
  ([x]: SchemeValue[]) => {
    const f = storeKey(x, '%save-place-restore!'), b = x as EdBuffer, pt = f === null ? undefined : places.get(f);
    if (pt === undefined || !event!.fresh || b.pt !== event!.pt) return false;
    b.pt = Math.max(0, Math.min(b.rope.length, pt));
    putPlaces([[f!, pt]]); record(newPlaces, f!);
    return true;
  });
D('%save-place-record!', 'BUFFER LIMIT', "Remember BUFFER's point for the file of the current visit, write or command, as the most recently visited, keeping LIMIT files (Number(LIMIT), 0 when not a number; at most 5000). #f, recording nothing, outside such an event.",
  ([x, limit]: SchemeValue[]) => {
    const f = storeKey(x, '%save-place-record!'), b = x as EdBuffer;
    if (f === null || !Number.isSafeInteger(b.pt) || b.pt < 0 || b.pt > b.rope.length) return false;
    putPlaces([[f, b.pt]]); record(newPlaces, f);
    placesMax = limitOf(limit, 0);
    savePlaces(); return true;
  });
D('%recentf-record!', 'BUFFER LIMIT', 'Put the file of the current visit or write first in the recent files, keeping LIMIT (Number(LIMIT), 300 when 0 or not a number; at most 5000). #f, recording nothing, outside such an event.',
  ([x, limit]: SchemeValue[]) => {
    const f = storeKey(x, '%recentf-record!');
    if (f === null) return false;
    recentMax = limitOf(limit, 300);
    recent = [f, ...recent.filter(x => x !== f)].slice(0, recentMax);
    record(newRecent, f); forgotten.delete(f);
    saveRecent(); return true;
  });
D('%recentf-cleanup!', '', 'Forget the recent files that no longer exist; remote files are kept. The number forgotten.', () => {
  const was = recent, remote = (f: string) => !!H.remoteFiles?.isPath(f);
  if (fsys() && fsys()!.exists) recent = recent.filter(f => remote(f) || fsys()!.exists!(f));
  else { const all = new Set(Ed.Store.list()); recent = recent.filter(f => remote(f) || all.has(f)); }
  const left = new Set(recent);
  for (const f of was) if (!left.has(f)) { record(forgotten, f); newRecent.delete(f); }
  saveRecent(); return was.length - recent.length;
});

/* The policy runs with BUFFER current. Whatever it raises, a quit too, is reported, and the visit, save, kill or
   command that called it goes on: the policy can keep something from being recorded, never stop the user. */
function policy(b: EdBuffer, run: () => void) {
  const was = E.current; E.current = b;
  try { L.resetOps(); run(); }
  catch (e) { try { Ed.reportError(e); } catch (e2) { console.error(e2); } }
  finally { if (Ed.bufferLive(was)) E.current = was; }
}
/* Run HOOK's functions with ARGS for the event E, each guarded; none once E's buffer is killed. */
function runEvent(e: StoreEvent, run: () => SchemeValue[], args: SchemeValue[]) {
  const outer = event;
  event = e;
  try {
    let fns: SchemeValue[] = [];
    policy(e.b, () => { fns = run(); });
    for (const f of fns) { if (!Ed.bufferLive(e.b)) break; policy(e.b, () => { L.apply(f, args); }); }
  } finally { event = outer; }
}
L.defvar('find-file-functions', NIL, 'Procedures called with BUFFER, FRESH and FILE each time FILE is visited, BUFFER current: FRESH is #t when the visit read the file into a new buffer, #f when it went to a buffer already visiting it. They run before find-file-hook and, on a fresh local visit, before the buffer is shown (save-place puts point back here). An error is reported and the visit goes on.');
L.defvar('after-write-functions', NIL, 'Procedures called with BUFFER and FILE, BUFFER current, after BUFFER is written to FILE. An error is reported and the save goes on.');
H.visited = (b, name, fresh) => {
  if (Ed.bufferLive(b)) runEvent({ b, file: name, fresh: !!fresh, pt: b.pt }, () => L.hookFns('find-file-functions'), [b, !!fresh, name]);
};
H.wrote = (b, name) => { if (Ed.bufferLive(b)) runEvent({ b, file: name }, () => L.hookFns('after-write-functions'), [b, name]); };

/* Show a filename on one line, distinguishing a raw Unix byte from a literal backslash escape. */
const escapeInPath = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029\udc80-\udcff]/gu;
function displayPath(s: string) {
  if (!escapeInPath.test(s)) return s;
  return s.replace(escapeInPath, ch => {
    const n = ch.charCodeAt(0);
    return n < 32 || ch === '\\' ? JSON.stringify(ch).slice(1, -1) : '\\u' + n.toString(16).padStart(4, '0');
  });
}

/* Only saved visits, in MRU order. On a filesystem host do not enumerate the working tree for these. */
H.recentVisits = (verify = true) => {
  const fs = fsys(), names = new Set<string>();
  const max = limitOf(L.get('recentf-max-saved-items'), 300);
  for (let i = 0; i < recent.length && i < max; i++) {
    const f = recent[i];
    if (H.remoteFiles?.isPath(f)) { names.add(f); continue; }
    const n = label(f);
    if (!names.has(n) && (!verify || (fs?.exists?.(f) ?? (host.asyncFiles || Ed.sync?.started || Ed.Store.get(n) !== null)))) names.add(n);
  }
  return [...names];
};
H.recentProjects = (files, max) => {
  const fs = Ed.host.files, root = L.get('project-root'), roots = new Set<string>();
  const configured = typeof root === 'string' && root ? (fs && !H.remoteFiles?.isPath(root) ? fs.resolve(root) : root).replace(/\/?$/, '/') : '';
  const repos = new Map<string, VcRepo | null>();
  for (const f of files) {
    const remote = H.remoteFiles?.isPath(f), path = fs && !remote ? fs.resolve(f) : f;
    const slash = f.indexOf('/');
    if (configured && path.startsWith(configured) && typeof root === 'string') roots.add(root);
    else {
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      let repo = repos.get(dir);
      if (fs && !remote && repo === undefined) {
        repo = Vc.repo(dir);
        repos.set(dir, repo);
      }
      if (repo) {
        const label = fs!.label(repo.root);
        roots.add((label === '.' ? repo.root : label).replace(/\/?$/, '/'));
      } else if (!remote && slash > 0 && !(fs && f.startsWith('~/'))) roots.add(f.slice(0, slash + 1));
    }
    if (roots.size === max) break;
  }
  return [...roots];
};
D('%known-projects', '', 'The projects of the recent files on this machine but the current one, a vector, the latest first; #f where Edwin has no files of a machine.', () => {
  const fs = host.files, b = cur(), root = L.get('project-root');
  if (!fs) return false;
  const file = b.directory && !b.directory.served ? b.directory.dir.replace(/\/*$/, '/-') : b.shared ? null : b.file;
  const [current] = typeof root === 'string' && root ? [root] : H.recentProjects!([fs.label(file ?? fs.cwd + '/-')], 1);
  const name = (dir: string) => H.remoteFiles?.isPath(dir) ? dir : fs.resolve(dir).replace(/\/*$/, '/');
  return H.recentProjects!(H.recentVisits!(false), Infinity).filter(dir => !current || name(dir) !== name(current));
});
/* Saved files, the most recently visited first and the rest by name. */
H.recentFiles = () => {
  const all = Ed.Store.list(), left = new Set(all), out: string[] = [];
  for (const f of recent) {
    if (H.remoteFiles?.isPath(f)) { out.push(f); continue; }
    const l = label(f);
    if (left.has(l)) { out.push(l); left.delete(l); }
    else if (fsys() && fsys()!.exists && !out.includes(l) && fsys()!.exists!(f)) out.push(l);
  }
  for (const f of all) if (left.has(f)) out.push(f);
  return out;
};
D('recentf-list', '', 'The recently visited files, most recent first.', () => listOf(H.recentVisits!(false)));
/* After a command that leaves point in a file buffer elsewhere than remembered, outside the minibuffer, Scheme's
   save-place-to-alist decides whether to remember it. */
{
  const prev = H.postCommand, record = intern('save-place-to-alist');
  H.postCommand = (def, b, failed) => {
    if (prev) prev(def, b, failed);
    const c = E.current;
    if (c.file && !E.mini && places.get(c.file) !== c.pt && L.fnOrNull(record)) runEvent({ b: c, file: c.file }, () => [L.fnOrNull(record)!], []);
  };
}

/* ---------- yasnippet: define-snippet in Scheme, TAB after the key expands it ---------- */
const snippets = new Map<string, Map<string, StackSnippet>>(); // mode name or '*' -> Map(key -> { template, doc })
const KEYCH = /[\p{L}\p{N}_-]/u;
function snippetsFor(mode: string) { return [snippets.get(mode), snippets.get('*')].filter(Boolean) as Map<string, StackSnippet>[]; }
function lookupSnippet(mode: string, key: string) { for (const m of snippetsFor(mode)) if (m.has(key)) return m.get(key); return null; }
D('define-snippet', 'mode key template [doc]', 'Define a snippet: in buffers of MODE (a major mode symbol, or #t for every mode) TAB after KEY replaces it with TEMPLATE. ${1:name} is a field asked for in the minibuffer (RET keeps "name"), $1 repeats it, $0 is where point ends.',
  ([mode, key, tpl, doc]: SchemeValue[]) => {
    const m = mode === true || mode === false ? '*' : nameOf(mode);
    if (!snippets.has(m)) snippets.set(m, new Map());
    snippets.get(m)!.set(str(key), { template: str(tpl), doc: typeof doc === 'string' ? doc : '' });
    return intern(key as string);
  });
D('snippet-keys', '[mode]', 'The snippet keys defined for MODE (default: the current buffer’s mode).', ([mode]: SchemeValue[]) => listOf([...new Set(snippetsFor(L.absent(mode) ? cur().mode : nameOf(mode)).flatMap(m => [...m.keys()]))]));
/* The snippet key ending at point, when point is at the end of the word. */
function keyAt(b: EdBuffer) {
  const t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  const end = b.pt;
  if (end <= lo || end > hi || (end < t.length && KEYCH.test(t.at(end)!))) return false;
  let start = end;
  while (start > lo && KEYCH.test(t.at(start - 1)!)) start--;
  if (start === end || (start === lo && lo > 0 && KEYCH.test(t.at(lo - 1)!))) return false;
  const found = lookupSnippet(b.mode, t.slice(start, end));
  return found ? [start + 1, end + 1, found.template] : false;
}
D('snippet-definition', '[KEY [BUFFER]]', 'Read #(TEMPLATE DOC) for KEY in BUFFER’s mode, or #f. Without KEY, look up the trigger at point and return #(START END TEMPLATE), or #f.', ([key, buffer]: SchemeValue[]) => {
  const b = Ed.toBuffer(buffer);
  if (L.absent(key)) return keyAt(b);
  const snippet = lookupSnippet(b.mode, str(key));
  return snippet ? [snippet.template, snippet.doc] : false;
});
globalThis.Yas = { keyAt };

/* ---------- page display preferences ---------- */
const paletteNames = { light: 'modus-operandi-tinted', dark: 'modus-vivendi-tinted' } as const;
/* data-theme is the one setting every frame shows (Ed.display.themeOf). It is shared with the host page: the
   value Edwin did not set itself is the host's, and auto (disable-theme) puts it back instead of removing it. */
let hostTheme = page.getAttr('theme'), ownTheme: unknown;
function setThemeAttr(v: string | undefined) {
  const now = page.getAttr('theme');
  if (now !== ownTheme) hostTheme = now;
  ownTheme = v;
  if (v === undefined) { page.setAttr('theme', hostTheme); ownTheme = hostTheme; }
  else page.setAttr('theme', v);
}
ownTheme = hostTheme;
persistent(() => {
  const saved = Meta.get('theme', null);
  if (saved === paletteNames.light) setThemeAttr('light');
  else if (saved === paletteNames.dark) setThemeAttr('dark');
});
D('display-preference', 'KEY [VALUE]', 'Read or set an editor display preference: palette (light, dark or #f = follow the host), ligatures (boolean; reads as terminal on a TTY), or center-columns (positive width). Palette overrides persist.', ([key, value]: SchemeValue[]) => {
  switch (nameOf(key)) {
    case 'palette': {
      if (value === undefined) return intern(Ed.display.themeOf(E.frame));
      const palette = value === false ? undefined : nameOf(value);
      if (palette !== undefined && palette !== 'light' && palette !== 'dark') return signal('wrong-type-argument', 'Expected a light or dark palette, or #f', value);
      setThemeAttr(palette);
      Meta.set('theme', palette ? paletteNames[palette] : null);
      E.metricsGen++;
      return value;
    }
    case 'ligatures':
      if (value === undefined) return E.frame?.backend?.tty ? intern('terminal') : page.getVar('ligatures') !== 'none';
      if (typeof value !== 'boolean') return signal('wrong-type-argument', 'Expected a ligature flag', value);
      return L.call('set-ligatures!', [value]);
    case 'center-columns':
      if (value === undefined) return Number(page.getVar('center-cols')) || 100;
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return signal('wrong-type-argument', 'Expected a positive column width', value);
      page.setVar('center-cols', String(value));
      return value;
    default: return signal('user-error', 'Unknown display preference', key);
  }
});

/* ---------- project files ---------- */
L.defvar('project-root', false, 'The root for project file picks and searches; #f uses the current project or directory.');
const PROJECT_LIMIT = 5000, PROJECT_WORK = 50_000, PROJECT_BATCH = 128, PROJECT_SLICE = 1024, PROJECT_WAIT_MS = 100;
const PROJECT_SKIP: Record<string, true> = { node_modules: true, target: true, result: true, __pycache__: true, dist: true, build: true, vendor: true };
type ProjectScanContext = Pick<EdJobContext, 'throwIfCancelled' | 'onCancel'>;
const trimDir = (p: string) => p.replace(/\/+$/, '') || '/';
const dirOf = (p: string) => {
  const k = p.lastIndexOf('/');
  return k < 0 ? null : p.slice(0, k) + (k === 0 ? '/' : '');
};
function tick() {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}

/* Purely lexical on the editor thread. In particular don't probe .git/.jj or call servedPath,
   which canonicalizes a local name on attached native frames. */
function projectScope(b: EdBuffer, checked = false): EdProjectScope {
  const files = host.files, remote = H.remoteFiles;
  const configured = L.get('project-root'), explicit = typeof configured === 'string' && configured ? configured : null;
  const directory = b.directory;
  const remoteRoot = explicit ?? directory?.dir ?? (remote?.isPath(b.file) ? remote.parent(b.file) : null);
  if (remote?.isPath(remoteRoot)) return { kind: 'ssh', root: remoteRoot };
  if (host.asyncFiles) {
    const root = Ed.browserFilePath(explicit ?? directory?.dir ?? '.', b);
    if (root !== null) return { kind: 'browser', root: explicit || directory || b.file ? root : null };
  }
  if (Ed.sync?.started) {
    const notes = L.get('notes-directory'), absolute = explicit && files?.resolve(explicit);
    const notesDir = typeof notes === 'string' && notes ? trimDir(notes) : null;
    if (!files || !explicit && (directory?.served || b.shared)
        || !(checked && H.localDaemonFiles) && notesDir && absolute && (absolute === notesDir || absolute.startsWith(notesDir === '/' ? '/' : notesDir + '/'))) {
      return { kind: 'served', root: explicit ?? directory?.dir ?? (b.shared && b.file ? dirOf(b.file) : null) };
    }
  }
  if (!files) return { kind: 'saved', root: explicit ?? directory?.dir ?? null };
  if (explicit || directory) return { kind: 'local', root: explicit ?? directory!.dir };
  const dir = b.file ? dirOf(files.resolve(b.file)) : null;
  return { kind: 'local', root: dir === files.cwd ? null : dir, discover: true };
}

/* The name of the directory a search of SCOPE goes through, short enough for a prompt. Above a local file that is the project the native scan finds by the
   same rule (project_root in native/src/natives.rs). Like the scan, it stays off the editor thread. */
async function searchedRoot({ root, discover }: EdProjectScope): Promise<string | null> {
  const files = host.files, probe = files?.tree?.probe;
  if (!discover || !probe) return root;
  const start = trimDir(files!.resolve(root ?? files!.cwd)), home = files!.resolve('~');
  const outside = (dir: string) => dir === '/' || (home + '/').startsWith(dir + '/');
  const named = (dir: string) => dir.startsWith(home + '/') ? '~' + dir.slice(home.length) : dir;
  for (let dir = start; !outside(dir); dir = trimDir(dirOf(dir)!)) for (const marker of ['.git', '.jj']) {
    const kind = (await probe(dir, marker)).entry?.kind;
    if (kind === 'dir' || kind === 'file') return named(dir);
  }
  return outside(start) ? null : named(start);
}

async function savedProjectFiles(root: string | null, ctx: ProjectScanContext, publish: EdProjectPublish): Promise<EdProjectInventory> {
  const storage = host.storage, prefix = root && root !== '/' ? trimDir(root) + '/' : '';
  const seen = new Set<string>();
  let batch: string[] = [], count = 0, work = 0, deadline = performance.now() + 6, truncated = false;
  for (const key of storage.iterKeys?.() ?? storage.keys()) {
    if (performance.now() >= deadline) {
      if (batch.length) { publish(batch, count); batch = []; }
      await tick();
      ctx.throwIfCancelled();
      deadline = performance.now() + 6;
    }
    if (++work > PROJECT_WORK) { truncated = true; break; }
    const name = Ed.Store.savedName(key);
    if (!name || !name.startsWith(prefix) || seen.has(name)) continue;
    const parts = name.slice(prefix.length).split('/');
    if (parts.some((part, i) => part.startsWith('.') || (i < parts.length - 1 && Object.hasOwn(PROJECT_SKIP, part)))) continue;
    if (count === PROJECT_LIMIT) { truncated = true; break; }
    seen.add(name);
    batch.push(name); count++;
    if (batch.length === PROJECT_BATCH) { publish(batch, count); batch = []; }
  }
  if (batch.length) publish(batch, count);
  return { truncated };
}

async function browserProjectFiles(root: string | null, ctx: ProjectScanContext, publish: EdProjectPublish | undefined,
    admit?: (name: string, entry: EdListedRead) => void): Promise<EdProjectInventory> {
  const files = host.asyncFiles!, dirs: { path: string; listed?: EdListedFile }[] = [{ path: root ?? '/browser' }];
  let project: EdListedRead['root'];
  let count = 0, work = 0, skippedDirs = 0, truncated = false;
  for (let i = 0; i < dirs.length; i++) {
    ctx.throwIfCancelled();
    let listing: EdHostDirectoryListing;
    try { listing = await files.list(dirs[i].path, dirs[i].listed, !!admit); }
    catch (e) { ctx.throwIfCancelled(); if (i === 0) throw e; skippedDirs++; continue; }
    ctx.throwIfCancelled();
    if (listing.dir !== dirs[i].path) signal('file-error', 'Unexpected browser inventory directory');
    const parentHandle = (listing as EdHostDirectoryListing & { parentHandle?: FileSystemDirectoryHandle }).parentHandle;
    if (admit && i === 0 && listing.dir !== '/device') project = { path: listing.dir, identity: listing.identity, handle: parentHandle };
    truncated ||= !!listing.truncated;
    let batch: string[] = [];
    for (const entry of listing.entries) {
      if (++work > PROJECT_WORK) { truncated = true; break; }
      if (entry.name.startsWith('.')) continue;
      if (!entry.name || /[\/\\\0]/.test(entry.name)) signal('file-error', 'Invalid browser inventory name');
      const path = `${listing.dir}/${entry.name}`;
      if (entry.kind === 'dir') {
        if (Object.hasOwn(PROJECT_SKIP, entry.name) || admit && !entry.handle && !entry.revision) continue;
        dirs.push({ path, listed: admit ? { parentIdentity: listing.identity, parentHandle,
          entryRevision: entry.revision ?? '', handle: entry.handle } : undefined });
      } else if (entry.kind === 'file') {
        if (count === PROJECT_LIMIT) { truncated = true; break; }
        if (admit) {
          if (entry.handle ? !entry.snapshot : !entry.revision) continue;
          admit(path, { handle: entry.handle, snapshot: entry.snapshot, revision: entry.revision, mtime: entry.mtime, size: entry.size,
            parentHandle, parentIdentity: listing.identity, root: project });
        }
        count++;
        if (publish) {
          batch.push(path);
          if (batch.length === PROJECT_BATCH) { publish(batch, count); batch = []; }
        }
      }
    }
    if (batch.length) publish!(batch, count);
    if (work > PROJECT_WORK || count === PROJECT_LIMIT) return { skippedDirs, truncated: truncated || i + 1 < dirs.length };
    await tick();
  }
  return { truncated, skippedDirs };
}

async function servedProjectFiles(root: string | null, ctx: ProjectScanContext, publish: EdProjectPublish, frame: EdFrame | null): Promise<EdProjectInventory> {
  type Page = EdProjectInventory & { names: string[]; cursor?: string };
  const sync = Ed.sync;
  let cursor: string | undefined, stopped: string | undefined, count = 0;
  const stop = () => {
    if (cursor === undefined) return;
    const id = cursor;
    cursor = undefined;
    if (id === stopped) return;
    stopped = id;
    void sync.call({ cmd: 'fs-project-files-cancel', args: [{ cursor: id }], frame }).catch(() => {});
  };
  ctx.onCancel(stop);
  try {
    do {
      const { error, value } = await sync.call({ cmd: 'fs-project-files', frame,
        args: [cursor !== undefined ? { cursor } : root ? { dir: trimDir(root) } : {}] });
      const page = value as Page | undefined;
      if (typeof page?.cursor === 'string') cursor = page.cursor;
      ctx.throwIfCancelled();
      if (error || !Array.isArray(page?.names))
        throw new L.SchemeError('file-error', `Cannot list project: ${error?.report || error?.condition || 'invalid directory listing'}`, []);
      cursor = page.cursor;
      const batch = page.names.slice(0, PROJECT_LIMIT - count);
      if (batch.length) { count += batch.length; publish(batch, count); }
      if (page.names.length > batch.length) return { ...page, truncated: true };
      if (!cursor) return page;
      await tick();
      ctx.throwIfCancelled();
    } while (cursor !== undefined);
    return {};
  } finally { stop(); }
}

async function projectFiles(scope: EdProjectScope, ctx: ProjectScanContext, publish: EdProjectPublish, frame = E.frame): Promise<EdProjectInventory> {
  ctx.throwIfCancelled();
  const { root, kind, discover } = scope;
  if (kind === 'ssh') return H.remoteFiles!.projectFiles(root!, publish, ctx.onCancel);
  if (kind === 'served') return servedProjectFiles(root, ctx, publish, frame);
  if (kind === 'browser') return browserProjectFiles(root, ctx, publish);
  if (kind === 'local') return await host.files?.projectFiles?.(root, publish, ctx.onCancel, discover) ?? {};
  return savedProjectFiles(root, ctx, publish);
}
const projectHome = (): EdProjectScope => ({
  root: null, kind: host.files ? 'local' : host.asyncFiles && !Ed.sync?.ready ? 'browser' : Ed.sync?.started ? 'served' : 'saved',
});
function projectFolders(dirs: Set<string>, names: string[]) {
  const browserPrefix = '/browser/';
  for (const f of names) {
    const start = f.startsWith(browserPrefix) ? browserPrefix.length : 0, k = f.indexOf('/', start);
    if (k > start) dirs.add(f.slice(0, k + 1));
  }
}
D('project-folders', '', 'The top-level folders represented in the bounded project inventory.', async () => {
  const dirs = new Set<string>();
  const job = Ed.jobs.start({ name: 'Project folders', foreground: true }, ctx =>
    projectFiles(projectHome(), ctx, names => projectFolders(dirs, names)));
  await Ed.jobs.wait(job);
  return listOf([...dirs].sort());
});
D('%project-inventory', 'WORKSPACE?', 'Return #(ROOT-OR-#F BACKEND START) for the workspace or current project. START takes JOB-NAME, ON-BATCH, ON-DONE and returns a cancel procedure. ON-BATCH receives a vector of raw paths; ON-DONE receives TRUNCATED?, SKIPPED-NAMES, SKIPPED-DIRS and may return a progress notice.',
  ([workspaceArg]: SchemeValue[]) => {
    const workspace = truthy(workspaceArg), scope = workspace ? projectHome() : projectScope(E.current);
    const { root, kind } = scope;
    const start: SchemeProcedure = ([name, batch, done]) => {
      const ownerFrame = E.frame, frame = ownerFrame || E.implicit, reader = frame.mini;
      const onBatch = L.toFn(batch), onDone = L.toFn(done);
      const call = (proc: SchemeProcedure, args: SchemeValue[]) => Ed.withFrame(frame, () => {
        L.resetOps();
        return L.apply(proc, args);
      });
      const job = Ed.jobs.start({
        name: str(name), quiet: true,
        owner: !workspace && kind === 'local' ? host.files!.resolve(root ?? host.files!.cwd) : root,
        kind: kind === 'served' || kind === 'ssh' ? 'network' : 'work',
      }, async ctx => {
        const scan = new ProjectCancel(), found: string[] = [];
        let shown = 0, count = 0, wake: (() => void) | undefined, waited = false, timer: ReturnType<typeof setTimeout> | undefined;
        let outcome: { status: EdProjectInventory } | { error: unknown } | undefined;
        const notify = () => { const resume = wake; wake = undefined; resume?.(); };
        const deliver = (size: number) => {
          clearTimeout(timer); timer = undefined; waited = false;
          const names = found.splice(0, size);
          shown += names.length;
          call(onBatch, [names]);
        };
        ctx.onCancel(() => { scan.cancel(); notify(); });
        void projectFiles(scope, {
          onCancel: scan.register,
          throwIfCancelled() {
            ctx.throwIfCancelled();
            if (scan.cancelled) throw new L.SchemeError('job-cancelled', 'Job cancelled', []);
          },
        }, (names, total) => {
          if (scan.cancelled || !names.length) return;
          if (count !== total) ctx.progress({ count: count = total, message: 'Files indexed' });
          for (const name of names) found.push(name);
          if (!shown) {
            // Make the first page visible to the reader immediately; queue the rest in bounded slices.
            try { deliver(PROJECT_BATCH); }
            catch (error) { outcome = { error }; scan.cancel(); }
          }
          notify();
        }, ownerFrame).then(
          status => { outcome ??= { status }; notify(); },
          error => { outcome ??= { error }; notify(); },
        );
        try {
          /* The reader ranks its whole list again for each delivery. So a delivery waits until it is as long as that
             list (or PROJECT_SLICE, which bounds one call), the scan ends, or its first name has waited PROJECT_WAIT_MS. */
          let deadline = performance.now() + 6;
          for (;;) {
            ctx.throwIfCancelled();
            // A failed scan still shows the names it found; a failed ON-BATCH, which cancels the scan, gets no more.
            if (outcome && (scan.cancelled || !found.length)) {
              if ('error' in outcome) throw outcome.error;
              const { truncated, skippedNames, skippedDirs } = outcome.status;
              const notice = call(onDone, [!!truncated, skippedNames ?? 0, skippedDirs ?? 0]);
              if (typeof notice === 'string') ctx.progress({ count: count || undefined, message: notice });
              return;
            }
            if (found.length && (outcome || waited || found.length >= Math.min(shown, PROJECT_SLICE))) {
              deliver(PROJECT_SLICE);
              if (performance.now() >= deadline) {
                await tick();
                deadline = performance.now() + 6;
              }
              continue;
            }
            const { promise, resolve } = Promise.withResolvers<void>();
            wake = resolve;
            if (found.length) timer ??= setTimeout(() => { waited = true; notify(); }, PROJECT_WAIT_MS);
            await promise;
            deadline = performance.now() + 6;
          }
        } finally {
          clearTimeout(timer);
          found.length = 0;
          if (!outcome && !scan.cancelled) scan.cancel();
        }
      });
      void job.promise.catch(error => {
        if (job.state === 'failed' && (!ownerFrame || E.frames.includes(ownerFrame))
            && frame.mini === reader && !reader?.done && !L.isQuit(error))
          Ed.withFrame(frame, () => { Ed.reportError(error); Ed.scheduleRender(); });
      });
      const cancel: SchemeProcedure = () => { job.cancel(); return false; };
      return cancel;
    };
    return [root ?? false, kind, start];
  });
D('%switch-project-tab', 'ROOT', 'Switch to an existing project tab, or set up ROOT (#f for the default). Return #t if a tab already existed.',
  ([root]: SchemeValue[]) => Ed.tabs.switchProject(root === false ? null : str(root)));
const { projectGrepJob } = globalThis.EdProjectGrep;
EdPool.define('project-grep', projectGrepJob);
const MAX_PROJECT_HITS = 5000, GREP_IN_FLIGHT = 4;
type GrepFile = string | EdLocalFileSnapshot | (EdDecodedFile & { revision: string; diskRevision?: EdDiskFileRevision });
type GrepLocalReceipt = { kind: 'local'; files: EdHostFiles; guard: EdLocalReadGuard };
type GrepReceipt = GrepLocalReceipt
  | { kind: 'browser'; files: EdHostAsyncFiles; guard: EdListedRead } | { kind: 'saved'; version: number };
type GrepSource = { buffer: EdBuffer; version: number; store: EdProjectScope['kind']; receipt?: GrepLocalReceipt }
  | { revision: number | string; receipt?: GrepReceipt; diskRevision?: EdDiskFileRevision; edit?: EdGrepEditProof };
type GrepMatch = EdProjectGrepHit & { source: GrepSource };

/* Only active transport work retains cancellation hooks. */
class ProjectCancel {
  private actions: (() => void)[] = [];
  cancelled = false;
  register: EdRegisterCancel = action => { if (this.cancelled) action(); else this.actions.push(action); };
  check = () => { if (this.cancelled) signal('quit', 'Project search cancelled'); };
  cancel() {
    this.cancelled = true;
    const actions = this.actions;
    this.actions = [];
    for (let i = actions.length - 1; i >= 0; i--) {
      try { actions[i](); } catch (error) { console.error(error); }
    }
  }
}

async function readGrepFile(name: string, receipt: GrepReceipt | undefined, register: EdRegisterCancel): Promise<GrepFile | null> {
  if (!receipt) return null;
  if (receipt.kind === 'saved') return !host.files && Ed.Store.revision(name) === receipt.version ? Ed.Store.get(name) : null;
  if (receipt.kind === 'browser') {
    if (host.asyncFiles !== receipt.files) return null;
    const saved = await receipt.files.read(name, 32 * 1024 * 1024, receipt.guard);
    if (!saved) return null;
    const file = EdFileCodec.decode(saved.bytes);
    return file.binary ? null : { ...file, revision: saved.revision };
  }
  if (host.files !== receipt.files) return null;
  const file = await receipt.files.readForVisit!(name, register, undefined, undefined, receipt.guard);
  return file && 'rope' in file && !file.format.binary ? file : null;
}
const grepText = (file: GrepFile) => typeof file === 'string' ? file : 'rope' in file ? file.rope.toString() : file.text;
function grepRevision(file: Exclude<GrepFile, string>) {
  if (file.diskRevision) {
    const r = file.diskRevision;
    return JSON.stringify([r.parent, r.location, r.identity, r.content, r.stamp, r.permissions]);
  }
  return file.revision;
}
function grepSameFile(name: string, file: GrepFile, source: { revision: number | string }) {
  return (typeof file === 'string' ? Ed.Store.revision(name) : grepRevision(file)) === source.revision;
}
function liveStore(b: EdBuffer, kind: EdProjectScope['kind']) {
  if (!b.file || H.remoteFiles?.isPath(b.file)) return false;
  if (kind === 'served') return !!b.shared;
  if (b.shared) return false;
  if (kind === 'browser') return b.browserRevision !== undefined && Ed.browserFilePath(b.file, b) === b.file;
  return kind === 'local' ? !!host.files : kind === 'saved' && !host.files && !host.asyncFiles;
}

// Without a worker only literals are allowed. Search overlapping, bounded rope
// slices, including for very long lines. Never flatten the source to show a page.
async function* literalBatches(name: string, text: Pick<Rope, 'length' | 'slice'>, pat: string,
    src: string, flags: string, source: GrepSource, check: () => void) {
  const re = new RegExp(src, flags + 'g');
  let hits: GrepMatch[] = [], count = 0, line = 1, start = 0, last = 0, deadline = performance.now() + 3;
  for (let at = 0; at < text.length; at += 16384) {
    if (performance.now() >= deadline) { await tick(); deadline = performance.now() + 3; }
    check();
    const chunk = text.slice(at, at + 16384 + pat.length), end = Math.min(16384, chunk.length);
    re.lastIndex = 0;
    let nl = chunk.indexOf('\n'), m;
    while ((m = re.exec(chunk)) && m.index < end) {
      while (nl >= 0 && nl < m.index) { line++; start = at + nl + 1; nl = chunk.indexOf('\n', nl + 1); }
      if (last !== line) {
        last = line;
        const from = start - at, to = from + 200;
        // Most rows are entirely in this search slice. Only lines crossing
        // its edges need a separate bounded read of their leading text.
        let excerpt: string;
        if (from >= 0 && (nl >= 0 || to <= chunk.length || at + chunk.length >= text.length)) {
          excerpt = chunk.slice(from, nl < 0 ? to : Math.min(nl, to));
        } else {
          excerpt = text.slice(start, start + 200);
          const cut = excerpt.indexOf('\n');
          if (cut >= 0) excerpt = excerpt.slice(0, cut);
        }
        hits.push({ name, line, col: at + m.index - start, text: excerpt, source });
        if (++count === 2000) { yield hits; return; }
        if (hits.length === 64) { yield hits; hits = []; check(); }
      }
      if (nl < 0 || nl >= end) break;
      re.lastIndex = nl + 1;
    }
    while (nl >= 0 && nl < end) { line++; start = at + nl + 1; nl = chunk.indexOf('\n', nl + 1); }
  }
  if (hits.length) yield hits;
}

async function* grepBatches(scope: EdProjectScope, pat: string, stop: ProjectCancel,
    pattern: GrepPattern, editable: boolean): AsyncGenerator<GrepMatch[]> {
  const { src, flags } = pattern, files = host.files, browser = host.asyncFiles;
  const ctx = { throwIfCancelled: stop.check, onCancel: stop.register };
  let { kind, root } = scope;
  const disk = new Map<string, GrepReceipt>();
  const beneath = (path: string, dir: string) => path.startsWith(dir.replace(/\/?$/, '/'));
  if (kind === 'local') {
    const status = await files!.projectFiles!(root, (names, _, versions) => {
      stop.check();
      if (versions?.length !== names.length) signal('file-error', 'Missing project inventory revisions');
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (!versions![i] || name.includes('\0') || /^\/ssh:/.test(name) || files!.resolve(name) !== name)
          signal('file-error', 'Invalid native project entry');
        disk.set(name, { kind: 'local', files: files!, guard: { revision: versions![i] } });
      }
    }, stop.register, scope.discover, true, H.servedRoot);
    if (!status?.root || !status.rootIdentity) {
      if (disk.size) signal('file-error', 'Missing project inventory root');
      return;
    }
    root = status.root;
    for (const [name, receipt] of disk) {
      if (!beneath(name, root) || receipt.kind !== 'local') return grepStale();
      receipt.guard.root = root; receipt.guard.rootIdentity = status.rootIdentity;
    }
    if (H.servedRoot && (root === H.servedRoot || beneath(root, H.servedRoot))) {
      kind = 'served'; disk.clear();
    }
  }
  if (kind === 'served' && H.servedRoot && root && (root === H.servedRoot || beneath(root, H.servedRoot)))
    root = root.slice(H.servedRoot.length).replace(/^\/+/, '') || null;
  if (kind === 'browser') {
    root ??= '/browser';
    await browserProjectFiles(root, ctx, undefined, (name, guard) => disk.set(name, { kind: 'browser', files: browser!, guard }));
  } else if (kind === 'saved') {
    await savedProjectFiles(root, ctx, names => {
      for (const name of names) disk.set(name, { kind: 'saved', version: Ed.Store.revision(name) });
    });
  }
  const targets: { name: string; b?: EdBuffer; receipt?: GrepReceipt }[] = [];
  const seen = new Set<string>();
  let liveWork = 0, deadline = performance.now() + 3;
  for (const b of E.buffers) {
    if (++liveWork > PROJECT_WORK || targets.length === PROJECT_LIMIT) break;
    if (performance.now() >= deadline) { await tick(); stop.check(); deadline = performance.now() + 3; }
    if (!b.file || b.name.startsWith(' ') || b.mode === 'special-mode' || b.directory || b.fileFormat?.binary || !liveStore(b, kind)) continue;
    const name = b.file, key = kind === 'local' ? files!.resolve(name) : name;
    if (kind === 'served' ? root && !beneath(key, root) : !disk.has(key)) continue;
    if (key.includes('\0') || key.split('/').some(s => s === '.' || s === '..') || seen.has(key)) continue;
    seen.add(key);
    if (editable && kind === 'local') targets.push({ name, b, receipt: disk.get(key) });
    else targets.push({ name, b });
  }
  for (const [name, receipt] of disk) if (!seen.has(name)) targets.push({ name, receipt });
  const running = new Set<ProjectCancel>();
  stop.register(() => { for (const read of [...running].reverse()) read.cancel(); });
  async function* scan({ name, b, receipt }: typeof targets[number]) {
    const task = new ProjectCancel();
    running.add(task);
    try {
      let file: GrepFile | null = null;
      const live = () => b && E.buffers.includes(b) && b.file === name && liveStore(b, kind) && !b.fileFormat?.binary;
      if (!b) {
        try { file = await readGrepFile(name, receipt, task.register); }
        catch { stop.check(); return; } // Vanished, unreadable or stale since inventory.
        if (file === null) return;
      }
      stop.check();
      if (b && !live()) return;
      const source: GrepSource = b ? { buffer: b, version: b.ver, store: kind }
        : { receipt, revision: receipt?.kind === 'saved' ? receipt.version : grepRevision(file as Exclude<GrepFile, string>) };
      if (editable && receipt?.kind === 'local') {
        if ('buffer' in source) source.receipt = receipt;
        else if (file && typeof file !== 'string') source.diskRevision = file.diskRevision;
      }
      if (pattern.literal && !EdPool.ok) {
        const text = b ? b.rope : typeof file === 'string' ? file : 'rope' in file! ? file.rope : file!.text;
        yield* literalBatches(name, text, pat, src, flags, source, () => {
          stop.check(); if ('buffer' in source && (!live() || source.buffer.ver !== source.version)) grepStale();
        });
        return;
      }
      const data = b ? { id: b.id } : { text: grepText(file!) };
      let offset = 0, line = 1, count = 0;
      while (count < 2000) {
        stop.check();
        const work = EdPool.run<EdProjectGrepBatch>('project-grep', { ...data, name, src, flags, max: Math.min(64, 2000-count), offset, line },
          { buffers: b ? [b] : undefined });
        const lane = new ProjectCancel(); lane.register(() => work.cancel?.({ hard: true }));
        running.add(lane);
        let result: EdProjectGrepBatch;
        try { result = await work; } finally { running.delete(lane); }
        stop.check();
        if ('buffer' in source) {
          if (!live()) return;
          if (offset && result.version !== source.version) return grepStale();
          source.version = result.version!;
        }
        if (!result.hits.length) return;
        yield result.hits.map(hit => ({ ...hit, source }));
        if (result.next === undefined) return;
        offset = result.next; line = result.hits[result.hits.length - 1].line + 1; count += result.hits.length;
      }
    } finally { running.delete(task); }
  }
  deadline = performance.now() + 3;
  for (let i = 0; i < targets.length; i += GREP_IN_FLIGHT) {
    stop.check();
    if (performance.now() >= deadline) { await tick(); stop.check(); deadline = performance.now() + 3; }
    const lanes = targets.slice(i, i + GREP_IN_FLIGHT).map(scan);
    const first = await Promise.all(lanes.map(lane => lane.next()));
    for (const [j, result] of first.entries()) if (!result.done) { yield result.value; yield* lanes[j]; }
  }
}
/* A pattern is a JS regexp, case-insensitive unless it has a capital; one that does not parse is literal. */
type GrepPattern = { src: string; flags: string; literal: boolean };
function patternOf(pat: string): GrepPattern {
  const ci = pat === pat.toLowerCase() ? 'i' : '';
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try { new RegExp(pat, 'u'); return { src: pat, flags: 'u' + ci, literal: pat === escape(pat) }; }
  catch { return { src: escape(pat), flags: 'u' + ci, literal: true }; }
}
/* Quote paths so a colon in a file name cannot be mistaken for the line or text delimiter. */
const quoteGrepField = (s: string) => JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
function grepLiveBuffer(x: GrepMatch) {
  if (!('buffer' in x.source)) return null;
  const { buffer: b, version } = x.source;
  return E.buffers.includes(b) && liveStore(b, x.source.store) && b.ver === version && b.file === x.name ? b : null;
}
const grepOpenFile = (name: string, receipt: GrepReceipt | undefined) =>
  !!receipt && E.buffers.some(b => b.file === name && liveStore(b, receipt.kind));
const grepSnapshot = (s: GrepSource) => 'receipt' in s && s.receipt?.kind === 'browser' && !!s.receipt.guard.snapshot;
const grepStale = () => signal('user-error', 'Project match is stale; run project search again');
function makeGrepBuffer(name: string, file: GrepFile, temporary = false) {
  const b = Ed.getBufferCreate(Ed.getBuffer(name) ? L.call('generate-new-buffer-name', [name]) as string : name);
  if (!temporary) b.file = name;
  if (!temporary && host.asyncFiles && typeof file !== 'string' && typeof file.revision === 'string') b.browserRevision = file.revision;
  b.mode = Ed.modeFor(name);
  if (typeof file === 'string') { b.text = file; Ed.clearUndo(b); Ed.markSaved(b); }
  else Ed.installDiskFile(b, file);
  return b;
}
function showGrepHit(b: EdBuffer, x: { line: number; col: number }, w = E.sel!) {
  if (w.buffer !== b) Ed.setWindowBuffer(b, w);
  b.pt = Math.min(b.rope.length, Ed.lineStartB(b, x.line) + x.col);
  E.recenter = 'center';
}

type GrepActions = { preview(id: SchemeValue, revision: SchemeValue): void;
  visit(id: SchemeValue, revision: SchemeValue): Promise<boolean>;
  edit(stream: SchemeValue): Promise<EdBuffer> };
const grepActions = new WeakMap<EdViewSource, GrepActions>();
const revisionOf = (x: GrepMatch) => 'version' in x.source ? x.source.version : x.source.revision;

async function* sshGrep(remote: EdRemoteFiles, root: string, pat: string, stop: ProjectCancel, editable: boolean) {
  const queue: EdRemoteHit[][] = [], prefix = root.replace(/\/+$/, '') + '/';
  let wake = Promise.withResolvers<void>(), finished = false, offset = 0;
  const pending = remote.grep(root, pat, batch => {
    stop.check();
    if (batch.some(x => !x.name.startsWith(prefix) || /(?:^|\/)\.{0,2}(?:\/|$)|\0/.test(x.name.slice(prefix.length)) || typeof x.revision !== 'string'))
      signal('file-error', 'Invalid SSH grep reply');
    queue.push(batch); wake.resolve();
  }, stop.register, editable || undefined).finally(() => { finished = true; wake.resolve(); });
  void pending.catch(() => {}); // Failure is delivered by the iterator, not by the transport callback.
  stop.register(() => wake.resolve());
  for (;;) {
    stop.check();
    if (finished) await pending;
    if (offset < queue.length) {
      yield queue[offset++].map(({ name, line, col, text, revision, edit }) =>
        ({ name, line, col, text, source: edit && editable ? { revision, edit } : { revision } }));
      if (offset === queue.length) offset = queue.length = 0;
    } else if (finished) return;
    else { wake = Promise.withResolvers<void>(); await wake.promise; }
  }
}

/* Project search previews are intentionally capped. Restore the exact logical
   row only after opting in, from the pinned live revision or a checked reread. */
const MAX_GREP_EDIT_TEXT = 2 * 1024 * 1024;
function grepEditLine(rope: Rope, hit: GrepMatch, remaining: number) {
  const count = rope.newlines(), n = hit.line;
  if (!Number.isSafeInteger(n) || n < 1 || n > count + 1) return grepStale();
  const start = rope.lineStart(n), eol = n <= count ? '\n' : '';
  const end = eol ? rope.lineStart(n + 1) - 1 : rope.length;
  if (end - start > remaining) return signal('user-error', 'Project grep results contain too much text to edit');
  const text = rope.slice(start, end);
  if (!text.startsWith(hit.text)) return grepStale();
  return { text, eol };
}

Ed.grepView = spec => {
  const pat = spec[1];
  const editable = spec.length === 3 && spec[2] === intern('editable');
  if (spec.length !== (editable ? 3 : 2) || typeof pat !== 'string' || pat.length > 4096 || !pat.trim() || pat.includes('\0'))
    return signal('user-error', 'Expected a nonempty project grep pattern (at most 4096 characters)');
  const searched = cur(), scope = projectScope(searched, true), dir = scope.root;
  const remote = H.remoteFiles, files = host.files, browser = host.asyncFiles;
  if (dir && (dir.length > 4096 || dir.includes('\0') || /^\/ssh:/.test(dir) && scope.kind !== 'ssh'))
    return signal('file-error', 'Invalid project grep directory');
  if (scope.kind === 'local' && (!files?.readForVisit || !files.projectFiles))
    return signal('file-error', 'No asynchronous checked project search on this backend');
  const pattern = patternOf(pat), ssh = scope.kind === 'ssh';
  if (ssh) {
    if (!remote?.visitMatch || !remote.grep || !dir || Ed.proc?.replaying() || globalThis.EdCursors?.replaying())
      return signal('file-error', 'No checked SSH grep on this route');
    remote.parent(dir); // Validate the SSH authority before starting a job.
  } else if (!pattern.literal && !EdPool.ok)
    return signal('user-error', 'Regular expressions require a search worker; literal project search is available');
  const frame = E.frame, owner = frame || E.implicit, w = E.sel!, pushJump = EC.prepareJump(w, searched, searched.pt);
  const stop = new ProjectCancel(), scan = ssh ? sshGrep(remote!, dir!, pat, stop, editable) : grepBatches(scope, pat, stop, pattern, editable);
  const issued: GrepMatch[] = [];
  let batch: GrepMatch[] = [], offset = 0, eof = false;
  const row = (id: SchemeValue, rev: SchemeValue) => {
    const x = typeof id === 'number' && Number.isSafeInteger(id) && issued[id];
    return x && rev === revisionOf(x) ? x : grepStale();
  };
  const orig = { b: w.buffer, ver: w.buffer.ver, pt: w.buffer.pt, start: w.start, prev: w.prev };
  let temporary: EdBuffer | null = null, displayed: EdBuffer | null = null, selected: GrepMatch | null = null, read: ProjectCancel | null = null;
  let previewPoint = 0;
  const currentWindow = () => owner.sel === w && (!frame || E.frames.includes(frame)) && (w.buffer === orig.b || w.buffer === displayed);
  const valid = () => !stop.cancelled && currentWindow() && E.buffers.includes(orig.b) && orig.b.ver === orig.ver
    && host.files === files && host.asyncFiles === browser && H.remoteFiles === remote
    && (!ssh || !Ed.proc?.replaying() && !globalThis.EdCursors?.replaying());
  const clear = () => {
    read?.cancel();
    read = null;
    if (displayed && w.buffer === displayed && currentWindow() && E.buffers.includes(orig.b)) {
      displayed.pt = Math.min(previewPoint, displayed.rope.length);
      Ed.setWindowBuffer(orig.b, w); orig.b.pt = Math.min(orig.pt, orig.b.rope.length); w.start = orig.start; w.prev = orig.prev;
    }
    displayed = selected = null;
    if (temporary && E.buffers.includes(temporary)) L.call('kill-buffer', [temporary]);
    temporary = null;
  };
  const show = (b: EdBuffer, x: GrepMatch) => {
    previewPoint = b.pt;
    showGrepHit(b, x, w);
    displayed = b;
    Ed.scheduleRender();
  };
  const preview = (id: SchemeValue, rev: SchemeValue) => {
    const x = id === false ? null : row(id, rev);
    if (selected === x && (!x || !('buffer' in x.source) || grepLiveBuffer(x))) return;
    clear();
    selected = x;
    if (!x || ssh || !owner.mini || !valid()) return;
    if ('buffer' in x.source) {
      const b = grepLiveBuffer(x);
      if (b) show(b, x);
      return;
    }
    if (grepOpenFile(x.name, x.source.receipt)) return;
    const source = x.source, request = read = new ProjectCancel();
    void readGrepFile(x.name, source.receipt, request.register).then(file => {
      if (read !== request) return;
      read = null;
      if (!owner.mini || !valid() || file === null || !grepSameFile(x.name, file, source) || grepOpenFile(x.name, source.receipt)) return;
      Ed.withFrame(owner, () => show(temporary = makeGrepBuffer(x.name, file, true), x));
    }, () => { if (read === request) read = null; }).catch(error => Ed.withFrame(owner, () => Ed.reportError(error)));
  };
  const visit = async (id: SchemeValue, rev: SchemeValue) => {
    const x = row(id, rev);
    const check = () => { if (!valid() || (E.frame || E.implicit) !== owner) grepStale(); };
    check(); clear();
    const commit = (b: EdBuffer, notify?: () => void) => {
      const version = b.ver;
      pushJump();
      if (w.buffer !== b) Ed.setWindowBuffer(b, w);
      notify?.();
      if (w.buffer === b && b.ver === version && (b.file || b.name) === x.name) showGrepHit(b, x, w);
    };
    if ('buffer' in x.source) commit(grepLiveBuffer(x) ?? grepStale());
    else if (ssh) {
      const request = new ProjectCancel();
      stop.register(() => request.cancel());
      const pending = remote!.visitMatch(x.name, x.source.revision as string, request.register, () => { request.check(); check(); }, commit, dir!);
      await Ed.jobs.waitFor(pending, () => request.cancel());
    } else {
      if (grepOpenFile(x.name, x.source.receipt)) return grepStale();
      const request = new ProjectCancel();
      stop.register(() => request.cancel());
      const file = await Ed.jobs.waitFor(readGrepFile(x.name, x.source.receipt, request.register).catch(() => null), () => request.cancel());
      check();
      if (file === null || !grepSameFile(x.name, file, x.source) || grepOpenFile(x.name, x.source.receipt)) return grepStale();
      const snapshot = grepSnapshot(x.source);
      const b = snapshot ? makeGrepBuffer(`Read-only snapshot: ${quoteGrepField(x.name)}`, file, true) : makeGrepBuffer(x.name, file);
      if (typeof file !== 'string' && file.diskRevision) Ed.noteDisk(b, undefined, file.diskRevision);
      else if (typeof file !== 'string' && 'rope' in file && file.diskStamp !== undefined) Ed.noteDisk(b, file.diskStamp);
      if (snapshot) { b.readOnly = true; commit(b); }
      else commit(b, () => { H.visited?.(b, x.name, false); Ed.runFileVisitHooks(b); });
    }
    return false;
  };
  const edit = async (stream: SchemeValue) => {
    const check = () => {
      stop.check();
      if (!valid() || (E.frame || E.implicit) !== owner) grepStale();
    };
    try {
      check(); clear();
      if (searched !== orig.b) return grepStale();
      if (!editable) return signal('user-error', 'Use project-find-regexp-editable to collect checked results');
      if (!ssh && scope.kind !== 'local') return signal('user-error', 'This project backend does not support editable grep results');
      // Discard the presentation pages, not the retained provider rows. A
      // caller may have already read pages and mutated even their IDs.
      while (!Ed.viewStreams.exhausted(stream)) {
        await Ed.viewStreams.next(stream, 64, 4);
        check();
      }
      if (!issued.length) return signal('user-error', 'No matches for ' + pat);
      const rows: EdGrepProjectRow[] = [];
      const live: GrepMatch[] = [];
      let previous: GrepSource | undefined, rope: Rope | undefined, proof: EdGrepEditProof | undefined;
      let verification: ProjectCancel | undefined;
      stop.register(() => verification?.cancel());
      let remaining = MAX_GREP_EDIT_TEXT, deadline = performance.now() + 4;
      for (const x of issued) {
        if (performance.now() >= deadline) { await tick(); check(); deadline = performance.now() + 4; }
        const source = x.source;
        remaining -= x.name.length + 32;
        if (remaining < 0) return signal('user-error', 'Project grep results contain too much text to edit');
        if (ssh) {
          if ('buffer' in source || !source.edit)
            return signal('user-error', 'An SSH match has no complete checked line; refine the search or use the match picker');
          remaining -= x.text.length;
          if (remaining < 0) return signal('user-error', 'Project grep results contain too much text to edit');
          rows.push({ file: x.name, label: x.name, n: x.line, col: x.col + 1, text: x.text, proof: source.edit });
          continue;
        }
        if (source !== previous) {
          const receipt = source.receipt;
          if (receipt?.kind !== 'local') return signal('user-error', 'A match has no checked local file receipt');
          const { files, guard } = receipt, file = x.name;
          if (files.resolve(file) !== file) return grepStale();
          if ('buffer' in source) {
            const b = grepLiveBuffer(x) ?? grepStale();
            const visitor = { buffer: b, version: source.version };
            rope = b.rope; live.push(x);
            proof = { prepare: ctx => Ed.prepareLocalGrepSource({ file, files, guard, visitor }, ctx) };
          } else {
            const revision = source.diskRevision;
            if (!revision) return signal('user-error', 'A match has no checked disk revision');
            if (grepOpenFile(file, receipt)) return grepStale();
            const request = verification = new ProjectCancel();
            const snapshot = await readGrepFile(file, receipt, request.register).catch(() => null);
            verification = undefined;
            check();
            if (!snapshot || typeof snapshot === 'string' || !('rope' in snapshot)
                || !grepSameFile(file, snapshot, source) || grepOpenFile(file, receipt)) return grepStale();
            rope = snapshot.rope;
            proof = { prepare: ctx => Ed.prepareLocalGrepSource({ file, files, guard, revision }, ctx) };
          }
          previous = source;
        }
        const line = grepEditLine(rope!, x, remaining);
        remaining -= line.text.length;
        rows.push({ file: x.name, label: x.name, n: x.line, col: x.col + 1, ...line, proof: proof! });
      }
      check();
      for (const x of live) if (!grepLiveBuffer(x)) return grepStale();
      return Ed.grepEdits.publish(owner, dir, rows);
    } finally { Ed.viewStreams.release(stream); }
  };
  type Page = { rows: EdViewRow[]; done: boolean };
  type Demand = { limit: number; ms: number; resolve(page: Page): void; reject(e: unknown): void };
  let demand = Promise.withResolvers<Demand | null>(), active: Demand | undefined, job: EdJob<void> | undefined;
  const start = () => {
    const work = Ed.jobs.start({ name: 'Project search', owner: dir, foreground: true, quiet: true }, async ctx => {
      ctx.onCancel(() => { stop.cancel(); demand.resolve(null); });
      while (!eof) {
        const req = await demand.promise;
        if (!req) return;
        demand = Promise.withResolvers<Demand | null>();
        const rows: EdViewRow[] = [];
        let deadline = performance.now() + req.ms;
        let labelSource: GrepSource | undefined, labelPath: string | undefined, labelPrefix = '';
        while (!eof) {
          if (performance.now() >= deadline) { await tick(); stop.check(); deadline = performance.now() + req.ms; }
          if (offset === batch.length) {
            const page = await scan.next();
            stop.check();
            if (page.done) { eof = true; break; }
            batch = page.value; offset = 0;
          }
          // Offer More only when another hit exists, even on an exact page boundary.
          if (rows.length === req.limit) break;
          const x = batch[offset++], id = issued.length;
          if (x.source !== labelSource || x.name !== labelPath) {
            labelSource = x.source; labelPath = x.name;
            labelPrefix = `${grepSnapshot(x.source) ? '[read-only snapshot] ' : ''}${quoteGrepField(x.name)}:`;
          }
          const label = `${labelPrefix}${x.line}: ${quoteGrepField(x.text).slice(1, -1)}`;
          issued.push(x); rows.push([id, revisionOf(x), [x.name, x.line, x.col, label]]);
          eof = issued.length >= MAX_PROJECT_HITS;
        }
        active = undefined; req.resolve({ rows, done: eof });
      }
    });
    // A job can be cancelled before its worker even starts.
    void work.promise.catch(error => { stop.cancel(); active?.reject(error); });
    return work;
  };
  const source: EdViewSource = {
    valid,
    close() {
      stop.cancel(); job?.cancel(); demand.resolve(null); void scan.return(undefined).catch(() => {});
      if (currentWindow()) Ed.withFrame(owner, clear); else clear();
      issued.length = batch.length = 0;
    },
    async read(limit, ms) {
      const answer = Promise.withResolvers<Page>();
      active = { limit, ms, resolve: answer.resolve, reject: answer.reject };
      demand.resolve(active);
      job ??= start();
      return answer.promise; // The waiting stream owns C-g and closes this job.
    },
  };
  grepActions.set(source, { preview, visit, edit });
  return source;
};
const actions = (stream: SchemeValue) => grepActions.get(Ed.viewStreams.check(stream)) ?? signal('user-error', 'Expected a project grep stream');
D('%project-grep-preview!', 'STREAM ID REVISION', 'Preview this checked match; #f as ID restores the original window.',
  ([s, id, rev]: SchemeValue[]) => { actions(s).preview(id, rev); return false; });
Ed.blockingEditorPrimitive('%project-grep-visit!', 'STREAM ID REVISION', 'Visit a checked project match; refuse if its file or buffer changed.',
  ([s, id, rev]) => actions(s).visit(id, rev));
Ed.blockingEditorPrimitive('%project-grep-edit-results!', 'STREAM', 'Publish an editable report from a checked project grep stream, then close the stream.',
  args => {
    if (args.length !== 1) return signal('wrong-number-of-arguments', '%project-grep-edit-results!', args.length);
    const stream = args[0];
    return Ed.jobs.waitFor(actions(stream).edit(stream), () => Ed.viewStreams.release(stream));
  });
Ed.blockingEditorPrimitive('%project-searched-root', '', 'The name of the directory a project search or file list from this buffer goes through, or #f.',
  async () => await searchedRoot(projectScope(cur())) ?? false);
D('%project-grep-field', 'NAME', 'NAME quoted as in a project grep report.', ([name]: SchemeValue[]) => quoteGrepField(str(name)));
D('%visit-grep-position', 'FILE LINE COL WINDOW RECORD', 'Visit FILE (including an unopened replica) at this explicit line and column.', ([file, line, col, window, record]: SchemeValue[]) => {
  const name = str(file), ln = L.S.int(line), column = L.S.int(col), w = E.sel!;
  if (window && window !== w) return grepStale();
  const pushJump = record ? () => L.apply(L.toFn(record), []) : EC.prepareJump(w, cur(), cur().pt);
  if (ln < 1 || column < 0) return signal('args-out-of-range', 'Expected a positive line and nonnegative column');
  const go = (b: EdBuffer | null | false) => {
    if (!b) return false;
    if (w !== E.sel) return grepStale();
    pushJump();
    showGrepHit(b, { line: ln, col: column });
    return false;
  };
  /* In served mode a direct call may need to open an unopened file as a replica. */
  const b = E.buffers.find(x => x.file === name) || Ed.getBuffer(name) || Ed.visit(name);
  return b instanceof Promise ? b.then(go) : go(b);
});
globalThis.Stack = { Meta, projectScope, projectFiles, displayPath };

/* ---------- the echo area: which-key waits, the root carries the Evil state, snipe matches are boxed ---------- */
/* The bindings of a pending prefix are rendered at once (the echo text is what it always was) and
   shown after which-key-idle-delay: until then data-which-key="wait" on the root hides them. */
let wkKeys = '', wkSince = 0, wkTimer: number | null = null;
function wrapLook() {
  const prevLook = H.look;
  H.look = (b, w) => {
    const o: EdLook = prevLook ? prevLook(b, w) : {};
    let wait = false;
    if (o.prefixHelp) {
      const delay = Math.max(0, Number(L.get('which-key-idle-delay')) || 0) * 1000;
      if (E.pendingKeys !== wkKeys) { wkKeys = E.pendingKeys; wkSince = Date.now(); }
      const left = wkSince + delay - Date.now();
      if (left > 0) {
        wait = true;
        if (!wkTimer) wkTimer = setTimeout(() => { wkTimer = null; if (E.pendingKeys && E.pendingKeys === wkKeys) Ed.render(); }, left + 5);
      }
    } else wkKeys = '';
    page.setAttr('which-key', wait ? 'wait' : undefined);
    if (wait) o.prefixWait = true;
    return o;
  };
}
whenLoaded(wrapLook);
/* Snipe highlight: after s, S (f, F, t, T under evil-snipe-override-mode), ; or , the visible matches of the snipe are boxed until the next command:
   those ahead of point, or every one when the scope is whole-visible. */
const SNIPERS = new Set(['evil-snipe-s', 'evil-snipe-S', 'evil-snipe-f', 'evil-snipe-F', 'evil-snipe-t', 'evil-snipe-T', 'evil-repeat-find-char', 'evil-repeat-find-char-reverse']);
{
  const prev = H.postCommand;
  H.postCommand = (def, b, failed) => {
    if (prev) prev(def, b, failed);
    const name = L.cmdSym(def).name, last = L.get('evil-snipe-last');
    if (failed || !SNIPERS.has(name) || !last || last === NIL || truthy(L.get('evil-last-find'))) { E.snipeHl = null; return; }
    const whole = L.get(name.startsWith('evil-snipe') ? 'evil-snipe-scope' : 'evil-snipe-repeat-scope') === intern('whole-visible');
    const fwd = truthy(L.car(L.cdr(last))) !== (name === 'evil-repeat-find-char-reverse');
    E.snipeHl = { b: E.current, str: L.car(last) as string, whole, fwd, pt: E.current.pt };
  };
}
/* The client rect of LEN characters at buffer position P in window W, from the rendered lines. */
function rectAt(w: EdWindow, p: number, len: number) {
  const view = w.view!, t = w.buffer.rope, ls = Ed.bol(t, p);
  const ln = view.querySelector(`.ln[data-o="${ls}"]`);
  if (!ln) return null;
  let off = p - ls, startNode: Node | null = null, startOff = 0;
  const doc = ln.ownerDocument, walker = doc.createTreeWalker(ln, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const n = node.nodeValue!.length;
    if (!startNode) { if (off < n) { startNode = node; startOff = off; off += len; } else { off -= n; continue; } }
    if (startNode && off <= n) { const r = doc.createRange(); r.setStart(startNode, startOff); r.setEnd(node, off); const rs = r.getClientRects(); return rs.length ? rs[0] : null; }
    if (startNode) off -= n;
  }
  return null;
}
function drawSnipe() {
  const f = E.frame; if (!f) return;
  let el = f.el('snipe');
  const h = E.snipeHl, w = E.sel;
  if (!h || !w || w.buffer !== h.b || E.mini) { if (el) el.hidden = true; return; }
  if (!el) { el = f.root!.ownerDocument.createElement('div'); el.className = 'snipe'; if (f.legacy) el.id = 'snipe'; f.root!.appendChild(el); f.parts.snipe = el; }
  const b = h.b, t = b.rope, fold = h.str === h.str.toLowerCase();
  const first = w.start, last = Ed.eol(t, Ed.lineStartB(b, Math.max(1, w.lastLine || Ed.lineNoB(b, w.start))));
  const hay = t.slice(first, Math.min(t.length, last + h.str.length)), nd = fold ? h.str.toLowerCase() : h.str, src = fold ? hay.toLowerCase() : hay;
  const frame = f.root!.getBoundingClientRect(), boxes: string[] = [], sc = Ed.frameScale(f);
  for (let k = src.indexOf(nd), n = 0; k >= 0 && n < 200; k = src.indexOf(nd, k + 1), n++) {
    if (!h.whole && (h.fwd ? first + k < h.pt : first + k > h.pt)) continue;
    const r = rectAt(w, first + k, h.str.length);
    if (r && r.width) boxes.push(`<div style="left:${(r.left - frame.left) / sc}px;top:${(r.top - frame.top) / sc}px;width:${r.width / sc}px;height:${r.height / sc}px"></div>`);
  }
  el.innerHTML = boxes.join(''); el.hidden = !boxes.length;
}
{
  const prev = H.renderOverlay;
  H.renderOverlay = () => {
    if (prev) prev();
    const b = E.sel && E.sel.buffer, st = b && E.evil ? EC.stateOf(b) : null;
    page.setAttr('evil-state', E.mini ? 'minibuffer' : st || 'emacs');
    drawSnipe();
  };
}
})();
