/* The browser host: what Edwin's core needs from a web page, in one place (R4.1).
   It loads before the core files. The core reaches the page only through globalThis.EdHost and through
   the frame objects it draws into (Ed.makeFrame); the Node host (host-node.cts) provides the same names.

   storage   string key-value store: localStorage, in memory when it is unavailable
   config    the shipped Scheme files, the texts the page fetched from scm/ (EdHost.sources)
   page      page-level presentation: the theme and other data attributes on <html>, CSS variables,
             style sheets, viewport and font events
   lifecycle onSuspend (the page is hidden or closed: flush what must persist), whenLoaded
   misc      clipboard, opening a link, scheduling (idle, next frame), CSP reports */
(function () {
'use strict';
const doc = document, root = doc.documentElement;
const mem = new Map<string, string>();
const volatile = new Map<string, string>();
let storageDB: Promise<IDBDatabase> | undefined;
/* IndexedDB holds the authoritative value for update(), including on plain HTTP. A renderer's
   localStorage cache can lag another renderer, so use it only to migrate old data and boot fast. */
function openStorageDB() {
  if (storageDB) return storageDB;
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const open = indexedDB.open('edwin-storage', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('updates');
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
  return storageDB = promise;
}
const storage: EdHostStorage = {
  get(k) {
    if (volatile.has(k)) return volatile.get(k)!;
    try { const v = localStorage.getItem(k); if (v !== null) return v; } catch (e) { /* in memory only */ }
    return mem.get(k) ?? null;
  },
  set(k, v) { v = String(v); volatile.delete(k); mem.set(k, v as string); try { localStorage.setItem(k, v as string); return true; } catch (e) { return false; } },
  remove(k) { volatile.delete(k); mem.delete(k); try { localStorage.removeItem(k); } catch (e) { /* in memory only */ } },
  keys() {
    const s = new Set(mem.keys());
    for (const k of volatile.keys()) s.add(k);
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k !== null) s.add(k); } } catch (e) { /* in memory only */ }
    return [...s];
  },
  async update(k, update) {
    let db: IDBDatabase;
    try { db = await openStorageDB(); }
    catch { volatile.set(k, update(storage.get(k))); return; }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const tx = db.transaction('updates', 'readwrite'), store = tx.objectStore('updates');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const read = store.get(k);
    read.onsuccess = () => {
      try {
        const value = update(typeof read.result === 'string' ? read.result : storage.get(k));
        const write = store.put(value, k);
        // Mirror in transaction order. Never use the mirror to merge once the record exists.
        write.onsuccess = () => { if (!storage.set(k, value)) volatile.set(k, value); };
      } catch (e) { tx.abort(); reject(e); }
    };
    await promise;
  },
};
/* The shipped Scheme: the texts the page fetched from scm/ (EdHost.sources = {name: text}), set by the standalone
   page before Ed.boot and by Ed.bootServed (R9.1). */
function config(name: string) {
  const src = globalThis.EdHost && globalThis.EdHost.sources;
  return src && Object.hasOwn(src, name) ? src[name] : null;
}
/* (require 'feature) and (load "file") read through the load path: the shipped files answer by basename. */
function readFile(p: string) { const base = String(p).replace(/^.*\//, ''); return config(base); }
const camel = (name: string) => name.replace(/-([a-z])/g, (m, c: string) => c.toUpperCase());
const page: EdHostPage = {
  getAttr(name) { return root.dataset[camel(name)]; },
  setAttr(name, v: string | null | undefined) { const k = camel(name); if (v === undefined || v === null) delete root.dataset[k]; else if (root.dataset[k] !== v) root.dataset[k] = v; },
  getVar(name) { return root.style.getPropertyValue('--' + name); },
  setVar(name, v) { root.style.setProperty('--' + name, String(v)); },
  prefersDark() { return !!(globalThis.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches); },
  addStyle(id, css) { if (doc.getElementById(id)) return; const st = doc.createElement('style'); st.id = id; st.textContent = css; doc.head.appendChild(st); },
  onResize(f) { addEventListener('resize', f); },
  onMedia(query, f) {
    const m = globalThis.matchMedia as typeof matchMedia | undefined ? matchMedia(query) : null;
    if (m && m.addEventListener) m.addEventListener('change', f); else if (m && m.addListener) m.addListener(f);
  },
  onFontsLoaded(f) { if (doc.fonts && doc.fonts.addEventListener) doc.fonts.addEventListener('loadingdone', f); },
};
globalThis.EdHost = {
  kind: 'browser', headless: false, storage, config, page,
  userConfig: () => null,
  readFile,
  loadPath: ['scm'],
  onSuspend(f) { addEventListener('pagehide', f); doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') f(); }); },
  whenLoaded(f) { if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', f); else f(); },
  setClipboard(s) { try { navigator.clipboard?.writeText(s).catch(() => {}); } catch (e) { /* not allowed here */ } },
  /* A new tab for a web URL; the page has no files of the machine's to open. */
  openUrl(target) {
    if (!/^(https?|mailto):/i.test(target)) return 'Not opened: a web frame opens http, https and mailto URLs only';
    /* With noopener, open gives null whether or not the tab opened: a blocked popup is not seen here. */
    try { open(target, '_blank', 'noopener'); return null; } catch (e) { return `Could not open ${target}`; }
  },
  onCspViolation(f: (ev: SecurityPolicyViolationEvent) => void) { doc.addEventListener('securitypolicyviolation', f); },
  idle: globalThis.requestIdleCallback as typeof requestIdleCallback | undefined ? f => requestIdleCallback(f, { timeout: 1000 }) : f => setTimeout(f, 50),
  nextFrame: f => requestAnimationFrame(f),
};
})();
