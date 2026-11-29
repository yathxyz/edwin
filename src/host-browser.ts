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

/* An image link can only name files from this page's explicit picker grants. No file contents are
   read by the picker itself, and link resolution never calls fetch or uses a URL from the buffer. */
type ImageDirectory = { name: string; file(parts: string[]): Promise<File | undefined> };
let imageDirectory: ImageDirectory | undefined;
const imageFiles = new Map<string, File>();
const imageUrls = new Map<number, string>();
let nextImageId = 0, decodeTail: Promise<unknown> = Promise.resolve();
const IMAGE_BYTES = 16 * 1024 * 1024, IMAGE_PIXELS = 16_000_000, PREVIEW_SIDE = 1536;

function insideDirectory(parts: readonly string[]) {
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part !== '..') normalized.push(part);
    else if (!normalized.length) return undefined;
    else normalized.pop();
  }
  return normalized.length ? normalized : undefined;
}
async function grantedImageFile(path: string) {
  if (/^[/\\]{2}|\0/.test(path)) return;
  const drive = /^[a-z]:[/\\]/i.test(path);
  if (!drive && /^[a-z][\w+.-]*:/i.test(path)) return;
  const local = (drive ? path.slice(2) : path).replace(/\\/g, '/'), absolute = local.startsWith('/');
  const parts = local.split('/').filter(part => part && part !== '.').map(part => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  if (parts.some(part => /[\\/\0]/.test(part))) return;
  const normalized = insideDirectory(parts);
  if (!normalized) return;
  const directory = imageDirectory;
  if (directory) {
    // A browser never learns the absolute path of a selected directory. Match an absolute
    // buffer path by the selected root's name, then resolve the suffix entirely within the grant.
    const root = absolute ? parts.indexOf(directory.name) : parts[0] === directory.name ? 0 : -1;
    const relative = root >= 0 ? insideDirectory(parts.slice(root + 1)) : undefined;
    if (root >= 0 && !relative) return;
    if (!absolute) {
      const file = await directory.file(normalized);
      if (file) return file;
    }
    if (relative) {
      const file = await directory.file(relative);
      if (file) return file;
    }
  }
  return imageFiles.get(normalized[normalized.length - 1]);
}
function pickImageFiles(directory: boolean) {
  const { promise, resolve } = Promise.withResolvers<File[]>();
  const input = doc.createElement('input');
  input.type = 'file';
  if (directory) {
    if (!('webkitdirectory' in input)) throw new Error('This browser does not support directory selection');
    input.webkitdirectory = true;
  } else input.accept = '.png,.jpg,.jpeg,image/png,image/jpeg';
  const finish = () => { const files = Array.from(input.files ?? []); input.remove(); resolve(files); };
  input.addEventListener('change', finish, { once: true });
  input.addEventListener('cancel', finish, { once: true });
  input.hidden = true;
  doc.body.appendChild(input);
  try {
    if (input.showPicker) input.showPicker();
    else input.click();
  } catch (e) { input.remove(); throw e; }
  return promise;
}
async function grantLocalImageAccess(kind: 'file' | 'directory') {
  if (kind === 'file') {
    const [file] = await pickImageFiles(false);
    if (!file) return false;
    imageFiles.set(file.name, file);
    return true;
  }
  const fileSystem: typeof globalThis & { showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle> } = globalThis;
  const picker = fileSystem.showDirectoryPicker;
  if (picker) {
    let root: FileSystemDirectoryHandle;
    try { root = await picker.call(globalThis); }
    catch (e) { if (e?.name === 'AbortError') return false; throw e; }
    imageDirectory = { name: root.name, async file(parts) {
      try {
        let dir = root;
        for (let i = 0; i + 1 < parts.length; i++) dir = await dir.getDirectoryHandle(parts[i]);
        return await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
      } catch (e) {
        if (e?.name !== 'NotFoundError' && e?.name !== 'TypeMismatchError') throw e;
      }
    } };
    return true;
  }
  const files = await pickImageFiles(true), name = files[0]?.webkitRelativePath.split('/')[0];
  if (!name) return false;
  const byPath = new Map(files.map(file => [file.webkitRelativePath.slice(name.length + 1), file]));
  imageDirectory = { name, async file(parts) { return byPath.get(parts.join('/')); } };
  return true;
}

async function imageHeader(file: File) {
  const h = new DataView(await file.slice(0, 24).arrayBuffer());
  if (h.byteLength === 24 && h.getUint32(0) === 0x89504e47 && h.getUint32(4) === 0x0d0a1a0a &&
      h.getUint32(8) === 13 && h.getUint32(12) === 0x49484452)
    return { mime: 'image/png', width: h.getUint32(16), height: h.getUint32(20) };
  if (h.byteLength < 2 || h.getUint16(0) !== 0xffd8) return;
  // JPEG metadata can precede the size marker. Search only the already size-checked file.
  const d = new DataView(await file.arrayBuffer()), n = d.byteLength;
  for (let i = 2; i + 1 < n;) {
    if (d.getUint8(i++) !== 0xff) return;
    while (i < n && d.getUint8(i) === 0xff) i++;
    if (i + 2 >= n) return;
    const marker = d.getUint8(i++);
    if (marker === 0xd9 || marker === 0xda || marker === 0xd8 || marker === 0) return;
    if (marker === 1) continue;
    const size = d.getUint16(i);
    if (size < 2 || i + size > n) return;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (size < 8) return;
      return { mime: 'image/jpeg', width: d.getUint16(i + 5), height: d.getUint16(i + 3) };
    }
    i += size;
  }
}
async function decodeLocalImage(file: File, mime: string): Promise<EdInlineImageLoadResult> {
  const bitmap = await createImageBitmap(file.slice(0, file.size, mime));
  const canvas = doc.createElement('canvas');
  try {
    if (bitmap.width * bitmap.height > IMAGE_PIXELS) return { error: 'Image exceeds the 16-megapixel limit' };
    // Use the oriented dimensions, but keep the decoded preview and its Blob bounded in memory.
    const scale = Math.min(1, PREVIEW_SIDE / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return { error: 'Cannot decode image' };
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } finally { bitmap.close(); }
  const { width, height } = canvas;
  const { promise, resolve } = Promise.withResolvers<Blob | null>();
  canvas.toBlob(resolve, mime);
  const blob = await promise;
  canvas.width = canvas.height = 0;
  if (!blob) return { error: 'Cannot decode image' };
  const src = URL.createObjectURL(blob), id = ++nextImageId;
  imageUrls.set(id, src);
  return { id, width, height, src };
}
async function loadLocalImage(path: string): Promise<EdInlineImageLoadResult> {
  let file: File | undefined;
  try { file = await grantedImageFile(path); }
  catch { return { error: 'Cannot read the granted image file' }; }
  if (!file) return { error: 'Image file not found in the browser grants' };
  if (file.size > IMAGE_BYTES) return { error: 'Image exceeds the 16 MiB file limit' };
  // Serialize both the compressed header scans and the full-size browser decodes. Only the
  // downsized preview survives a successful decode, even for a PNG that contains animation.
  const result = decodeTail.then(async (): Promise<EdInlineImageLoadResult> => {
    const header = await imageHeader(file);
    if (!header || !header.width || !header.height) return { error: 'Expected a valid PNG or JPEG image' };
    if (header.width * header.height > IMAGE_PIXELS) return { error: 'Image exceeds the 16-megapixel limit' };
    return decodeLocalImage(file, header.mime);
  }).catch(() => ({ error: 'Cannot decode image' }));
  decodeTail = result;
  return result;
}
function releaseLocalImage(id: number) {
  const src = imageUrls.get(id);
  if (src) { URL.revokeObjectURL(src); imageUrls.delete(id); }
}
globalThis.EdHost = {
  kind: 'browser', headless: false, storage, config, page,
  userConfig: () => null,
  readFile,
  grantLocalImageAccess, loadLocalImage, releaseLocalImage,
  loadPath: ['scm'],
  onSuspend(f) { addEventListener('pagehide', f); doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') f(); }); },
  whenLoaded(f) { if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', f); else f(); },
  setClipboard(s) { try { navigator.clipboard?.writeText(s).catch(() => {}); } catch (e) { /* not allowed here */ } },
  openUrl(url) { try { return !!open(url, '_blank', 'noopener'); } catch (e) { return false; } },
  onCspViolation(f: (ev: SecurityPolicyViolationEvent) => void) { doc.addEventListener('securitypolicyviolation', f); },
  idle: globalThis.requestIdleCallback as typeof requestIdleCallback | undefined ? f => requestIdleCallback(f, { timeout: 1000 }) : f => setTimeout(f, 50),
  nextFrame: f => requestAnimationFrame(f),
};
})();
